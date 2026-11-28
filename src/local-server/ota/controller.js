// The OTA state machine of the local server — ScanPro_OTA_API.md §4, Allied Star's side of it.
//
//   POST /scanpro/v1/update { action, target, sessionId, package }   → handlePost()
//   GET  /scanpro/v1/update/status                                    → getStatus()
//
// download   downloading ─▶ verifying ─▶ downloaded                     (failed on the way)
// install    verifying ─▶ installing ─▶ restarting ─▶ [service replaced] ─▶ completed | failed
//
// Only `target = app` is simulated. Firmware OTA is out of scope for this simulator (Weimin,
// 2026-11-16): a `target = firmware` request is valid per the contract but answers
// 400 E_UPDATE_UNSUPPORTED, the code a real service gives when it cannot do the update.
//
// One controller is one run of SprintRayScanService. Installing the app replaces that service, so
// at `restarting` this controller hands over to the host (`requestRestart`): the HTTP server goes
// down, and after a delay a NEW controller is built from what is on disk and `resume()`s — it
// compares the installed version with the persisted `toVersion`, exactly the check §4.5 asks the
// real new service to make. Nothing crosses the restart in memory except the simulator switches.
//
// The rules the code follows, all from the contract:
//   - one download or install at a time (§4.1) — the rest get E_UPDATE_IN_PROGRESS;
//   - a refused POST leaves the last status alone; an accepted one replaces it (§4.5 "until the next POST");
//   - one package per target, deleted after a successful install or a verify failure, kept after any
//     other install failure so the install can be retried as is (§4.4 "包的保留");
//   - `sessionId` is made by the web, one per update: required on every POST, kept on disk with the
//     status and with the downloaded package, echoed by the response and by /update/status, and
//     stamped on every telemetry event of the step it started (§4.4–§4.6);
//   - telemetry on both steps (§4.6): `app.update_download_*` and `app.update_install_*`. Every
//     `_started` is followed by exactly one `_completed`, and a failure is that `_completed` event
//     with `result: "failed"`. `eventData` holds the fields of the contract's tables and no other.
//
// The `contract` simulator switch set to 1.1 plays a service released before `sessionId`: the field
// is ignored, never returned, and none of those events is sent. The switch is read when a POST is
// accepted: a step that is already running ends under the contract it started with.

import { isoWithOffset, OTA_EVENTS } from '../../telemetry.js';
import { OtaAborted, OtaFailure, OtaRequestError } from './errors.js';
import { md5File, realDownload, simulatedDownload, sleep } from './download.js';
import { failPercent, faultMatches } from './sim.js';
import { IDLE_STATUS } from './store.js';
import { compareVersions } from './versions.js';

// `updating_firmware` is a contract phase too, but firmware is not simulated, so it never occurs.
export const ACTIVE_PHASES = new Set(['downloading', 'verifying', 'installing', 'restarting']);
const ACTIONS = ['download', 'install'];
const TARGETS = ['app', 'firmware'];
const MD5_RE = /^[0-9a-f]{32}$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Progress phases stall here, mid-bar, where a real stuck transfer would show — not at 0 %.
const STALL_PERCENT = 30;

// ---------------------------------------------------------------------------
// Request validation — everything §4.4 lists under E_INVALID_ARGUMENT
// ---------------------------------------------------------------------------
const invalid = (message) => new OtaRequestError(400, 'E_INVALID_ARGUMENT', message);

/**
 * @param {object} body
 * @param {object} [opts]
 * @param {boolean} [opts.allowHttp]  accept an http:// package URL (simulator switch)
 * @param {boolean} [opts.requireSessionId]  false plays a pre-1.2 service, which does not look at the field
 * @returns {{ action: string, target: string, sessionId: string|null, pkg: { version: string, url: string, md5: string|null } }}
 * @throws {OtaRequestError} E_INVALID_ARGUMENT
 */
export function validateUpdateRequest(body, { allowHttp = false, requireSessionId = true } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid('the request body must be a JSON object');
  const { action, target } = body;
  if (!ACTIONS.includes(action)) throw invalid('`action` must be "download" or "install"');
  if (!TARGETS.includes(target)) throw invalid('`target` must be "app" or "firmware"');

  let sessionId = null;
  if (requireSessionId) {
    if (typeof body.sessionId !== 'string' || !UUID_RE.test(body.sessionId)) {
      throw invalid('`sessionId` is required and must be a UUID');
    }
    sessionId = body.sessionId;
  }

  const p = body.package;
  if (!p || typeof p !== 'object' || Array.isArray(p)) throw invalid('`package` is required and must be an object');
  if (typeof p.version !== 'string' || p.version.trim() === '') throw invalid('`package.version` is required and must be a non-empty string');
  if (typeof p.url !== 'string' || p.url.trim() === '') throw invalid('`package.url` is required and must be a non-empty string');

  let url;
  try {
    url = new URL(p.url);
  } catch {
    throw invalid('`package.url` must be an absolute https:// URL');
  }
  const okScheme = url.protocol === 'https:' || (allowHttp && url.protocol === 'http:');
  if (!okScheme) {
    throw invalid(
      allowHttp ? '`package.url` must be an absolute http(s):// URL' : '`package.url` must be an absolute https:// URL'
    );
  }

  if (p.md5 !== undefined && p.md5 !== null && !(typeof p.md5 === 'string' && MD5_RE.test(p.md5))) {
    throw invalid('`package.md5` must be 32 hexadecimal characters, or null / omitted');
  }

  return {
    action,
    target,
    sessionId,
    // MD5 compares case-insensitively (§4.3), so it is kept lower-case from here on.
    pkg: { version: p.version, url: p.url, md5: p.md5 ? p.md5.toLowerCase() : null },
  };
}

/** The install's package must be the download's package: same version, url and md5 (§4.3/§4.4). */
export function samePackage(a, b) {
  return Boolean(a && b) && a.version === b.version && a.url === b.url && (a.md5 ?? null) === (b.md5 ?? null);
}

// ---------------------------------------------------------------------------
// Controller
// ---------------------------------------------------------------------------
/**
 * @param {object} opts
 * @param {ReturnType<import('./store.js').openOtaStore>} opts.store
 * @param {object} opts.sim  live simulator switches (see sim.js); shared, may change at any time
 * @param {{ getStatus: () => object|Promise<object> }} opts.scanPro  the host's ScanPro model
 * @param {(opts: { delayMs: number, portSwitch: boolean, restartPort: number|null }) => void} [opts.requestRestart]
 * @param {(eventName: string, eventData: object, opts?: object) => void} [opts.emitTelemetry]
 * @param {(msg: string) => void} [opts.log]
 */
export function createOtaController({
  store,
  sim,
  scanPro,
  requestRestart,
  emitTelemetry = () => {},
  log = () => {},
}) {
  const abort = new AbortController();
  const signal = abort.signal;
  let job = null;

  const data = () => store.data;

  // ---- what this machine has installed ------------------------------------------------------
  function effectiveScanPro(base = {}) {
    return {
      installed: sim.scanPro.installed ?? Boolean(base.installed),
      running: sim.scanPro.running ?? Boolean(base.running),
      // An OTA-installed version wins over the configured one: after a simulated update, /status
      // has to report the new version or the Scan tab's success check (§5 "完成") can never pass.
      version: data().installed.app ?? (base.version ? String(base.version) : null),
    };
  }

  // ---- status ---------------------------------------------------------------------------------
  // `updatedAt` moves only when something visible changes — it is what the Scan tab uses to tell
  // "slow" from "stuck" (§5 "卡住判断"), so a stall must leave it frozen.
  function setStatus(patch) {
    Object.assign(data().status, patch, { updatedAt: isoWithOffset() });
    store.save();
  }

  function replaceStatus(status, run) {
    const now = isoWithOffset();
    // Built on IDLE_STATUS so the fields keep the contract's order whatever the caller passed.
    data().status = { ...IDLE_STATUS, ...status, startedAt: now, updatedAt: now };
    data().run = run;
    store.save();
  }

  // ---- fault injection ------------------------------------------------------------------------
  function consumeFault() {
    const f = sim.fail;
    if (f.remaining !== null) {
      f.remaining -= 1;
      if (f.remaining <= 0) sim.fail = null;
    }
    return f;
  }

  function throwIfForced(action, phase, percent) {
    const f = sim.fail;
    if (!faultMatches(f, action, phase)) return;
    if (percent !== null && percent < failPercent(f)) return;
    consumeFault();
    throw new OtaFailure(f.code, `simulated failure: ${f.code} forced at ${action}/${phase} (simulator switch, not a real fault)`);
  }

  async function maybeStall(action, phase, percent) {
    if (!faultMatches(sim.stall, action, phase)) return;
    if (percent !== null && percent < STALL_PERCENT) return;
    const untilMs = sim.stall.untilMs ?? null;
    // A timed stall while downloading plays a network that is lost and comes back: the download is
    // paused, then resumed (§4.6). An open-ended stall is a download that hangs: nothing is sent,
    // and the frozen `updatedAt` is all the Scan tab has to go by.
    const lostNetwork = action === 'download' && phase === 'downloading' && untilMs !== null;
    log(`OTA: stalling at ${action}/${phase}${untilMs !== null ? ` for ${untilMs / 1000}s` : ' until the stall switch is cleared'}`);
    if (lostNetwork) emitStep(OTA_EVENTS.downloadPaused, { reason: 'network_lost' });
    const started = Date.now();
    while (faultMatches(sim.stall, action, phase)) {
      if (untilMs !== null && Date.now() - started >= untilMs) {
        sim.stall = null; // a timed stall happens once
        break;
      }
      await sleep(200, signal);
    }
    log(`OTA: resuming ${action}/${phase}`);
    if (lostNetwork) emitStep(OTA_EVENTS.downloadResumed);
  }

  // Every progress tick passes through here: the place faults are injected and progress recorded.
  async function checkpoint(action, phase, percent) {
    if (signal.aborted) throw new OtaAborted();
    throwIfForced(action, phase, percent);
    const st = data().status;
    if (st.phase !== phase || st.percent !== percent) setStatus({ phase, percent });
    await maybeStall(action, phase, percent);
  }

  // A phase with no measurable progress (verifying, installing): it lasts `ms`, and a fault or a
  // stall lands halfway through it.
  async function timedPhase(action, phase, ms) {
    if (data().status.phase !== phase) setStatus({ phase, percent: null });
    await sleep(ms / 2, signal);
    await checkpoint(action, phase, null);
    await sleep(ms / 2, signal);
  }

  // ---- telemetry (§4.6) -------------------------------------------------------------------------
  // Every event of a step carries the `sessionId` of the POST that started it and the `toVersion`
  // it is about — both read from the persisted status, so the event a new service sends after the
  // restart still has them. A step accepted by a pre-1.2 service (the `contract` switch) was saved
  // without a `sessionId` and sends none of these events. That saved value decides, not the switch
  // as it stands now: a step that sent its `_started` under 1.2 still owes its `_completed` when
  // the switch is changed while it runs.
  function emitStep(eventName, eventData = {}) {
    const st = data().status;
    if (!st.sessionId) return;
    const severity =
      eventName === OTA_EVENTS.downloadPaused ? 'warning' : eventData.result === 'failed' ? 'error' : 'info';
    emitTelemetry(eventName, { toVersion: st.toVersion, ...eventData }, {
      severity,
      sessionId: st.sessionId,
      // Stamped here, when it happens — the sender still has the identity and the OS version to
      // read before the batch goes out (§4.6: `occurredAt` is when the result was decided).
      occurredAt: isoWithOffset(),
      // The batch's app.version is the version of the service that sends it: what an update left
      // installed, else the version this step started from.
      appVersion: data().installed.app ?? st.fromVersion ?? undefined,
    });
  }

  // `eventData` of the two `_started` events. Optional fields are left out when there is no value,
  // never sent as null (§4.6).
  const started = () => (data().status.fromVersion ? { fromVersion: data().status.fromVersion } : {});

  // `eventData` of a step's `_completed` event. A failure is not an event of its own: it is this
  // event with `result: "failed"` and the code /update/status reports. `durationMs` counts from the
  // step's `_started`, which is the status's `startedAt` — on disk, so it spans a service restart.
  function completed(errorCode, optional = {}) {
    const startedAtMs = Date.parse(data().status.startedAt ?? '');
    return {
      ...(errorCode ? { result: 'failed', errorCode } : { result: 'success' }),
      ...(Number.isNaN(startedAtMs) ? {} : { durationMs: Math.max(0, Date.now() - startedAtMs) }),
      ...optional,
    };
  }

  // ---- failure --------------------------------------------------------------------------------
  function failStep(err, { action, target }) {
    if (err instanceof OtaAborted || signal.aborted) return; // the "process" is gone; persist nothing
    const failure = err instanceof OtaFailure ? err : new OtaFailure('E_UNKNOWN', err?.message ?? String(err));
    // A failed download leaves nothing worth keeping; an install keeps its package for a retry
    // unless the package itself is what failed verification.
    if (action === 'download' || failure.code === 'E_VERIFY_FAILED') store.deletePackage(target);
    setStatus({ phase: 'failed', error: { code: failure.code, message: failure.message } });
    log(`OTA: ${action} ${target} failed — ${failure.code}: ${failure.message}`);
    if (action === 'install') {
      emitStep(OTA_EVENTS.installCompleted, completed(failure.code));
    } else {
      // The package server's own answer, when that is what ended the download.
      emitStep(OTA_EVENTS.downloadCompleted, completed(failure.code, failure.httpStatus ? { httpStatus: failure.httpStatus } : {}));
    }
  }

  // ---- download -------------------------------------------------------------------------------
  async function runDownload({ target, pkg, startPercent = 0 }) {
    const action = 'download';
    try {
      store.ensureTargetDir(target);
      const dest = store.packagePath(target, pkg.url);
      const cp = (percent) => checkpoint(action, 'downloading', percent);
      const result =
        sim.downloadMode === 'real'
          ? await realDownload({ url: pkg.url, dest, signal, bytesPerSec: sim.downloadBytesPerSec, checkpoint: cp })
          : await simulatedDownload({
              url: pkg.url,
              version: pkg.version,
              dest,
              signal,
              sizeBytes: sim.simulatedSizeBytes,
              bytesPerSec: sim.downloadBytesPerSec,
              checkpoint: cp,
              startPercent,
            });

      await timedPhase(action, 'verifying', sim.verifyMs);
      // A simulated download has no real bytes to hash against `package.md5`; force
      // `download.verifying:E_VERIFY_FAILED` to exercise the mismatch path in that mode.
      if (pkg.md5 && !result.simulated && result.md5 !== pkg.md5) {
        throw new OtaFailure('E_VERIFY_FAILED', `MD5 mismatch: package.md5 is ${pkg.md5}, the downloaded file is ${result.md5}`);
      }

      data().packages[target] = {
        package: pkg,
        // Kept with the package: asking for this download again answers with this id (§4.4).
        sessionId: data().status.sessionId,
        path: dest,
        size: result.size,
        md5: result.md5,
        simulated: Boolean(result.simulated),
        verifiedAt: isoWithOffset(),
      };
      setStatus({ phase: 'downloaded', percent: 100 });
      log(`OTA: downloaded ${target} ${pkg.version} (${result.simulated ? 'simulated' : `${result.size} bytes, md5 ${result.md5}`})`);
      emitStep(OTA_EVENTS.downloadCompleted, completed(null, { downloadedBytes: result.size }));
    } catch (err) {
      failStep(err, { action, target });
    }
  }

  // ---- install --------------------------------------------------------------------------------
  // The second verification of §4.3: the file must still be the one that was verified after the
  // download, still match `package.md5`, and carry the Alliedstar Authenticode signature.
  async function verifyForInstall(rec) {
    await timedPhase('install', 'verifying', sim.verifyMs);
    const actual = await md5File(rec.path);
    if (actual !== rec.md5) {
      throw new OtaFailure('E_VERIFY_FAILED', `the package changed on disk since it was downloaded (MD5 ${actual}, verified as ${rec.md5})`);
    }
    if (rec.package.md5 && !rec.simulated && actual !== rec.package.md5) {
      throw new OtaFailure('E_VERIFY_FAILED', `MD5 mismatch: package.md5 is ${rec.package.md5}, the file is ${actual}`);
    }
    if (sim.signatureInvalid) {
      throw new OtaFailure('E_VERIFY_FAILED', 'the installer is not signed with the Alliedstar Authenticode certificate (simulated)');
    }
  }

  async function runAppInstall({ pkg }) {
    const target = 'app';
    try {
      await verifyForInstall(store.downloadedPackage(target));
      await timedPhase('install', 'installing', sim.installMs);

      // The installer has run. Whether it took is decided by the NEW service after the restart,
      // from the version on disk — so a forced restarting failure or a version mismatch simply
      // leaves the old version in place, and resume() finds it there.
      let failAfterRestart = null;
      if (faultMatches(sim.fail, 'install', 'restarting')) {
        const f = consumeFault();
        failAfterRestart = { code: f.code, message: `simulated failure: ${f.code} forced at install/restarting (simulator switch, not a real fault)` };
      }
      if (!sim.versionMismatch && !failAfterRestart) data().installed.app = pkg.version;
      data().run.failAfterRestart = failAfterRestart;
      setStatus({ phase: 'restarting', percent: null });
      await sleep(sim.restartingHoldMs, signal);

      log(`OTA: installer finished; the service is being replaced (back in ${sim.restartDelayMs} ms${sim.restartPort ? ` on port ${sim.restartPort}` : sim.portSwitch ? ' on another port' : ''})`);

      if (requestRestart) {
        requestRestart({ delayMs: sim.restartDelayMs, portSwitch: sim.portSwitch, restartPort: sim.restartPort });
      } else {
        // No host to restart us (a bare controller in a test): settle in place, as a new service would.
        await sleep(sim.restartDelayMs, signal);
        await resume();
      }
    } catch (err) {
      failStep(err, { action: 'install', target });
    }
  }

  // ---- public ---------------------------------------------------------------------------------
  const busy = () => job !== null || ACTIVE_PHASES.has(data().status.phase);

  // The status as a caller of /update/status sees it.
  function reportedStatus() {
    const status = { ...data().status, error: data().status.error ? { ...data().status.error } : null };
    // A pre-1.2 service has never heard of `sessionId`: its status has no such field.
    if (sim.contract === '1.1') delete status.sessionId;
    return status;
  }

  /**
   * POST /scanpro/v1/update.
   * @returns {Promise<{ action, target, sessionId, phase, fromVersion, toVersion }>} the 200 body
   *   (no `sessionId` when the `contract` switch plays a pre-1.2 service)
   * @throws {OtaRequestError}
   */
  async function handlePost(body) {
    const withSessionId = sim.contract !== '1.1';
    const { action, target, sessionId, pkg } = validateUpdateRequest(body, {
      allowHttp: sim.allowHttpPackageUrl,
      requireSessionId: withSessionId,
    });
    const sp = effectiveScanPro(await scanPro.getStatus());

    // In the order of the contract's error table.
    if (!sp.installed) {
      throw new OtaRequestError(400, 'E_SCAN_NOT_INSTALLED', 'ScanPro is not installed, or its install path is invalid');
    }
    // Firmware OTA is not simulated. The contract's answer for "this service cannot do this
    // update" is E_UPDATE_UNSUPPORTED, which sends the Scan tab to its manual fallback.
    if (target === 'firmware') {
      throw new OtaRequestError(400, 'E_UPDATE_UNSUPPORTED', 'firmware OTA is not implemented by this simulator; only target "app" is simulated');
    }
    if (sim.unsupported) {
      throw new OtaRequestError(400, 'E_UPDATE_UNSUPPORTED', `the installed ScanPro (${sp.version ?? 'unknown version'}) does not support OTA updates`);
    }
    if (busy()) {
      const st = data().status;
      throw new OtaRequestError(400, 'E_UPDATE_IN_PROGRESS', `a ${st.action} of ${st.target} is already in progress (phase ${st.phase})`);
    }
    const cmp = compareVersions(sp.version, pkg.version);
    if (cmp !== null && cmp >= 0) {
      throw new OtaRequestError(400, 'E_ALREADY_UP_TO_DATE', `ScanPro ${sp.version} is already at or above ${pkg.version}`);
    }
    const fromVersion = sp.version;
    // The 200 body. `id` is the request's sessionId, except for a package that is already on disk.
    const accepted = (phase, id = sessionId) => ({
      action,
      target,
      ...(withSessionId ? { sessionId: id } : {}),
      phase,
      fromVersion,
      toVersion: pkg.version,
    });

    if (action === 'install') {
      const rec = store.downloadedPackage(target);
      if (!rec || !samePackage(rec.package, pkg)) {
        throw new OtaRequestError(
          400,
          'E_PACKAGE_NOT_DOWNLOADED',
          rec
            ? `the downloaded ${target} package is ${rec.package.version} (${rec.package.url}); download this package first`
            : `no downloaded ${target} package; download it first`
        );
      }
      if (sp.running) {
        throw new OtaRequestError(400, 'E_SCAN_ALREADY_RUNNING', 'ScanPro is running; close it before installing');
      }

      replaceStatus(
        { action, target, sessionId, phase: 'verifying', fromVersion, toVersion: pkg.version },
        { action, target, package: pkg }
      );
      log(`OTA: install ${target} ${fromVersion ?? '?'} → ${pkg.version}`);
      emitStep(OTA_EVENTS.installStarted, started());
      job = runAppInstall({ pkg }).finally(() => {
        job = null;
      });
      return accepted('verifying');
    }

    // download
    const rec = store.downloadedPackage(target);
    if (rec && samePackage(rec.package, pkg)) {
      // Nothing is downloaded again, so this is still the earlier download: it answers with the
      // sessionId saved with the package, not the request's (§4.4), and sends no event. A package
      // saved without one (by a pre-1.2 service) takes the request's from here on.
      const saved = withSessionId ? (rec.sessionId ??= sessionId) : null;
      replaceStatus(
        { action, target, sessionId: saved, phase: 'downloaded', percent: 100, fromVersion, toVersion: pkg.version },
        { action, target, package: pkg }
      );
      log(`OTA: ${target} ${pkg.version} is already downloaded and verified`);
      return accepted('downloaded', saved);
    }
    // One package per target: a different one replaces it, and the old one goes first.
    if (rec) store.deletePackage(target);

    replaceStatus(
      { action, target, sessionId, phase: 'downloading', percent: 0, fromVersion, toVersion: pkg.version },
      { action, target, package: pkg }
    );
    log(`OTA: download ${target} ${pkg.version} from ${pkg.url} (${sim.downloadMode})`);
    emitStep(OTA_EVENTS.downloadStarted, started());
    job = runDownload({ target, pkg }).finally(() => {
      job = null;
    });
    return accepted('downloading');
  }

  /**
   * What a freshly started service does with the state it finds on disk (§4.5 "状态持久化").
   * A step that was still active when the previous service went away is settled here: an app
   * install by comparing versions, anything else as interrupted.
   */
  async function resume() {
    const st = data().status;
    if (!ACTIVE_PHASES.has(st.phase)) return;
    const run = data().run ?? {};

    if (st.action === 'download' && sim.interruptedDownload === 'resume' && run.package) {
      // The download belongs to the service, not to whoever asked for it: a restarted service
      // carries on, so a web page reopened afterwards finds it still moving. A real download starts
      // over (no Range support assumed); the simulated one continues from the persisted percent.
      const startPercent = sim.downloadMode === 'simulated' ? (st.phase === 'verifying' ? 100 : st.percent ?? 0) : 0;
      setStatus({ phase: 'downloading', percent: startPercent, error: null });
      log(`OTA: resuming the interrupted download of ${st.target} ${run.package.version} at ${startPercent}%`);
      job = runDownload({ target: st.target, pkg: run.package, startPercent }).finally(() => {
        job = null;
      });
      return;
    }

    if (st.action === 'download') {
      store.deletePackage(st.target);
      setStatus({ phase: 'failed', error: { code: 'E_DOWNLOAD_FAILED', message: 'the service stopped while the package was downloading; download it again' } });
      log('OTA: resumed an interrupted download as failed');
      emitStep(OTA_EVENTS.downloadCompleted, completed('E_DOWNLOAD_FAILED'));
      return;
    }

    // An app install: the new service decides by the version it finds installed.
    const installed = effectiveScanPro(await scanPro.getStatus()).version;
    const cmp = compareVersions(installed, st.toVersion);
    const matches = cmp === null ? installed === st.toVersion : cmp === 0;
    if (st.phase === 'restarting' && !run.failAfterRestart && matches) {
      store.deletePackage('app');
      setStatus({ phase: 'completed', percent: 100 });
      log(`OTA: the new service reports ${installed} — install completed`);
      // "Success: when the new version first starts" (§4.6) — that is now.
      emitStep(OTA_EVENTS.installCompleted, completed(null));
      return;
    }
    const error =
      run.failAfterRestart ??
      (st.phase === 'restarting'
        ? { code: 'E_INSTALL_FAILED', message: `the service restarted reporting version ${installed ?? 'null'}, expected ${st.toVersion}` }
        : { code: 'E_INSTALL_FAILED', message: `the service stopped during ${st.phase}; install again` });
    // The package survives anything but a verify failure, so the install can be retried as is.
    if (error.code === 'E_VERIFY_FAILED') store.deletePackage('app');
    setStatus({ phase: 'failed', error });
    log(`OTA: install did not take — ${error.code}: ${error.message}`);
    emitStep(OTA_EVENTS.installCompleted, completed(error.code));
  }

  return {
    handlePost,
    resume,
    /** GET /scanpro/v1/update/status */
    getStatus: reportedStatus,
    /** /status as the simulator reports it: OTA-installed version and switch overrides applied. */
    decorateStatus: (base) => ({ ...base, ...effectiveScanPro(base) }),
    busy,
    /** Everything the developer skin / control route shows. */
    snapshot: () => ({
      status: reportedStatus(),
      packages: data().packages,
      installed: { app: data().installed.app ?? null },
      busy: busy(),
    }),
    /** Back to a never-updated install. Abandons whatever step is running. */
    reset() {
      abort.abort();
      store.reset();
    },
    /**
     * The simulated process goes away: running steps stop, nothing more is written. Resolves once
     * the step has unwound, so a successor never races it for the same package file.
     */
    dispose() {
      abort.abort();
      return job ?? Promise.resolve();
    },
    /** Resolves once the running step (if any) has ended — for tests. */
    idle: () => job ?? Promise.resolve(),
  };
}
