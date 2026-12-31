// `serve` — run the ScanPro local HTTP service headlessly, without Electron.
//
// This is the faithful shape of the real deployment: the resident service is a separate
// process from ScanPro, and its /start *launches* the app. Here /start hands the payload to
// the OS handler for the URL scheme, so whatever `register` (or a packaged build) claimed
// that scheme is what starts up — the same route the browser's deep link takes.
//
// It is also the quicker way to see what the web side sees: probe the port range, inspect the
// CORS headers, watch the payload arrive. Add --run-flow to handle the payload in-process
// instead of launching anything — exchange the code and upload a scan before answering.

import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import {
  loadConfig,
  loadLocalServerConfig,
  loadOtaSimEnv,
  loadRemoteSupportConfig,
  otaSimControlEnabled,
  packageVersion,
} from './config.js';
import { fail, info, ok, step } from './log.js';
import { runFlow } from './core/flow.js';
import { createConsoleReporter } from './core/console-reporter.js';
import {
  applySimPatch,
  defaultSim,
  describeSim,
  startScanProLocalServer,
  summarizeArgument,
} from './local-server/index.js';
import { DEFAULT_STATE_DIR } from './identity.js';
import { applyRemoteSimPatch, defaultRemoteSim } from './remote-support/sim.js';
import { parseTimings } from './remote-support/time.js';
import { createLaunchTelemetry } from './telemetry.js';
import { schemeStatus } from './scheme/index.js';
import { openWithOsHandler, waitForApplication } from './scheme/open.js';

const SIM_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES_DIR = resolve(SIM_DIR, 'fixtures');

export const SERVE_COMMANDS = new Set(['serve']);

export const SERVE_USAGE = `Run the ScanPro local HTTP service (loopback only):
    node --env-file-if-exists=.env src/index.js serve [options]

  serve options:
    --port-start <n>       first port to try (default 29083, or $SCANPRO_LOCAL_SERVER_PORT_START)
    --port-end <n>         last port to try  (default 29183, or $SCANPRO_LOCAL_SERVER_PORT_END)
    --version <v>          version string /status reports (default: this package's version)
    --scheme <s>           URL scheme whose OS handler /start launches
                           (default $SCANPRO_URL_SCHEME, else openScanPro)
    --not-installed        report installed=false, to exercise the web side's "not installed" path
    --installed            report installed=true even with no URL-scheme handler registered
                           (OTA needs installed=true; the handler lookup can also take seconds)
    --running              report running=true before any /start call (install → E_SCAN_ALREADY_RUNNING)
    --run-flow             handle /start in-process (exchange + upload) instead of launching
                           the desktop app
    --allow-any-host       skip the loopback Host check (DNS-rebinding guard)
    --state-dir <dir>      where OTA state + packages live (default $SCANPRO_STATE_DIR,
                           else ~/.sprintray-scanpro-example)

  OTA (POST /update, GET /update/status — target "app" only; firmware answers E_UPDATE_UNSUPPORTED).
  Everything below is a simulator switch, NOT part of the contract:
    --ota-contract <1.2|1.1>
                           contract version to play (default 1.2). 1.1 is a local server released
                           before sessionId: it ignores the field, returns none and sends no
                           app.update_* events
    --real-download        really download package.url (default: simulated, no network)
    --download-speed <MB/s>  simulated speed, or a throttle on the real download (default 64)
    --simulated-size <MB>  size the simulated download pretends to fetch (default 2150)
    --install-time <s>     how long "installing" lasts (default 4)
    --restart-hold <s>     how long "restarting" is visible before the server goes down (default 2.5)
    --restart-delay <s>    how long the server stays down while it is "replaced" (default 5)
    --port-switch          come back from the restart on the next port up
    --restart-port <n>     come back from the restart on exactly this port
    --fail <spec>          force a failure: [download.|install.]<phase>:<E_CODE>[@percent]
                           phase: downloading | verifying | installing | restarting
                           e.g. downloading:E_DOWNLOAD_FAILED@30, installing:E_INSTALL_FAILED
    --fail-once <spec>     same, but only the first time (so the retry succeeds)
    --stall <spec>         freeze progress, updatedAt included: [download.|install.]<phase>[:<s>]
                           phase: downloading | verifying | installing; no seconds = until cleared
    --bad-signature        the installer's Authenticode check fails (install → E_VERIFY_FAILED)
    --version-mismatch     the new service still reports the old version (→ E_INSTALL_FAILED)
    --ota-unsupported      every POST /update → E_UPDATE_UNSUPPORTED
    --no-update-route      an older local server: /update and /update/status answer 404
    --inactive-session     every route, OPTIONS too, answers 503 E_INACTIVE_SESSION

  Rescan (GET /scan-sessions/{scanSessionId}). Each /start with a case.ID is recorded under the
  state dir, so the lookup answers like ScanPro's raw data would. Simulator switches:
    --scan-session-answer <auto|exists|missing>
                           force the lookup's answer for any valid id (default auto)
    --scan-session-delay <s>  hold every lookup this long (the web times out at 3 s)
    --no-scan-session-route   an older local server: GET /scan-sessions/{id} answers 404
    --allow-http-package   accept http:// package URLs (the contract requires https://)
    --interrupted-download <resume|fail>
                           what a restarted service does with an unfinished download
                           (default resume: it carries on; fail: E_DOWNLOAD_FAILED)
    --sim-control          mount GET/POST /scanpro/v1/_sim and POST /scanpro/v1/_sim/reset
    --ota-reset            forget every update, package and OTA-installed version at startup

  Remote commands (claim, logs.collect, MQTT — see README "Remote commands"). Off by default:
    --remote-commands      switch them on (or SCANPRO_REMOTE_COMMANDS=1). Needs SCANPRO_BASE_URL and
                           SCANPRO_API_KEY. A second one on the same computer needs its own
                           --state-dir
    --remote-timings <l>   change the client's waits, as <name>=<seconds>,... (or
                           SCANPRO_REMOTE_TIMINGS), e.g. sessionExpiry=120,renewAfter=60
    Simulator switches, NOT part of the contract:
    --remote-crash-at <step>
                           kill this process there: claimed | running | collecting | uploading |
                           uploaded | reporting | reported
    --remote-network <mode>[:<s>]
                           down (nothing gets out) | mqtt-down (MQTT is swallowed, HTTPS works);
                           no seconds = until changed
    --remote-cut-at <step>[:<s>]
                           pull the network when that step is reached (default 60 s)
    --remote-lose-response <call>
                           lose one answer: claim | running | renew | result | credentials |
                           register | put | confirm
    --remote-slow-collect <s>
                           collecting the logs takes this long
    --remote-scanner <connected|busy|none>
                           whether the firmware log can be read (default connected)
    --remote-log-size <MB> add this much log that does not compress, to reach the size limits
    --remote-no-logs       there is no log folder
    -h, --help             show this help`;

function parseServeArgs(argv) {
  const out = {
    portStart: null,
    portEnd: null,
    version: null,
    scheme: null,
    installed: true,
    forceInstalled: false,
    running: false,
    runFlow: false,
    allowAnyHost: false,
    stateDir: null,
    simControl: false,
    otaReset: false,
    // OTA simulator switches, as a patch for applySimPatch — on top of the env's.
    sim: {},
    remoteCommands: false,
    remoteTimings: null,
    // The remote-command switches, as a patch for applyRemoteSimPatch.
    remoteSim: {},
    help: false,
  };
  const number = (flag, value) => {
    const n = Number(value);
    if (value === undefined || !Number.isFinite(n) || n < 0) throw new Error(`${flag} needs a non-negative number`);
    return n;
  };
  // <name>[:<seconds>]
  const timed = (flag, value) => {
    const [name, seconds] = String(value ?? '').split(':');
    return { name, seconds: seconds === undefined ? undefined : number(flag, seconds) };
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') out.help = true;
    else if (a === '--installed') out.forceInstalled = true;
    else if (a === '--state-dir') out.stateDir = argv[++i];
    else if (a === '--sim-control') out.simControl = true;
    else if (a === '--ota-reset') out.otaReset = true;
    else if (a === '--ota-contract') out.sim.contract = argv[++i];
    else if (a === '--real-download') out.sim.downloadMode = 'real';
    else if (a === '--download-speed') out.sim.downloadBytesPerSec = number(a, argv[++i]) * 1024 * 1024;
    else if (a === '--simulated-size') out.sim.simulatedSizeBytes = number(a, argv[++i]) * 1024 * 1024;
    else if (a === '--install-time') out.sim.installMs = number(a, argv[++i]) * 1000;
    else if (a === '--restart-hold') out.sim.restartingHoldMs = number(a, argv[++i]) * 1000;
    else if (a === '--restart-delay') out.sim.restartDelayMs = number(a, argv[++i]) * 1000;
    else if (a === '--port-switch') out.sim.portSwitch = true;
    else if (a === '--restart-port') out.sim.restartPort = number(a, argv[++i]);
    else if (a === '--fail') out.sim.fail = argv[++i];
    else if (a === '--fail-once') out.sim.failOnce = argv[++i];
    else if (a === '--stall') out.sim.stall = argv[++i];
    else if (a === '--bad-signature') out.sim.signatureInvalid = true;
    else if (a === '--version-mismatch') out.sim.versionMismatch = true;
    else if (a === '--ota-unsupported') out.sim.unsupported = true;
    else if (a === '--no-update-route') out.sim.noUpdateRoute = true;
    else if (a === '--inactive-session') out.sim.inactiveSession = true;
    else if (a === '--scan-session-answer') out.sim.scanSessionAnswer = argv[++i];
    else if (a === '--scan-session-delay') out.sim.scanSessionDelayMs = number(a, argv[++i]) * 1000;
    else if (a === '--no-scan-session-route') out.sim.noScanSessionRoute = true;
    else if (a === '--allow-http-package') out.sim.allowHttpPackageUrl = true;
    else if (a === '--interrupted-download') out.sim.interruptedDownload = argv[++i];
    else if (a === '--remote-commands') out.remoteCommands = true;
    else if (a === '--remote-timings') out.remoteTimings = argv[++i];
    else if (a === '--remote-crash-at') out.remoteSim.crashAt = argv[++i];
    else if (a === '--remote-network') {
      const { name, seconds = null } = timed(a, argv[++i]);
      Object.assign(out.remoteSim, { network: name, networkSeconds: seconds });
    } else if (a === '--remote-cut-at') {
      const { name, seconds = 60 } = timed(a, argv[++i]);
      Object.assign(out.remoteSim, { cutAt: name, cutSeconds: seconds });
    } else if (a === '--remote-lose-response') out.remoteSim.loseResponse = argv[++i];
    else if (a === '--remote-slow-collect') out.remoteSim.slowCollectSeconds = number(a, argv[++i]);
    else if (a === '--remote-scanner') out.remoteSim.scanner = argv[++i];
    else if (a === '--remote-log-size') out.remoteSim.logSizeMb = number(a, argv[++i]);
    else if (a === '--remote-no-logs') out.remoteSim.noLogs = true;
    else if (a === '--scheme') out.scheme = argv[++i];
    else if (a === '--port-start') out.portStart = Number.parseInt(argv[++i], 10);
    else if (a === '--port-end') out.portEnd = Number.parseInt(argv[++i], 10);
    else if (a === '--version') out.version = argv[++i];
    else if (a === '--not-installed') out.installed = false;
    else if (a === '--running') out.running = true;
    else if (a === '--run-flow') out.runFlow = true;
    else if (a === '--allow-any-host') out.allowAnyHost = true;
    else throw new Error(`unknown option for serve: ${a}`);
  }
  return out;
}

/**
 * Run the service until the process is interrupted.
 * @returns {Promise<number>} an exit code; only returned when the service could not start
 */
export async function runServeCommand(argv, env = process.env) {
  const args = parseServeArgs(argv);

  if (args.help) {
    console.log(SERVE_USAGE);
    return 0;
  }

  const options = loadLocalServerConfig(env, { appVersion: packageVersion(), installPath: SIM_DIR });

  if (args.portStart) options.portRangeStart = args.portStart;
  if (args.portEnd) options.portRangeEnd = args.portEnd;
  if (args.version) options.reportedVersion = args.version;
  if (args.allowAnyHost) options.checkHost = false;

  // The OTA simulator switches: defaults, then the env file, then the flags. A bad value fails
  // here, before the port is bound, rather than at the first /update.
  const sim = defaultSim();
  applySimPatch(sim, loadOtaSimEnv(env));
  applySimPatch(sim, args.sim);
  if (args.forceInstalled) sim.scanPro.installed = true;
  const otaStateDir = args.stateDir ?? options.stateDir ?? DEFAULT_STATE_DIR;

  // Remote commands: checked here for the same reason — a missing key or a mistyped switch should
  // not come up an hour later, in the middle of a test.
  const remoteConfig = loadRemoteSupportConfig(env, args.remoteCommands || undefined);
  if (args.remoteTimings !== null) remoteConfig.timings = parseTimings(args.remoteTimings);
  const remoteOn = remoteConfig.enabled;
  const remoteSim = applyRemoteSimPatch(defaultRemoteSim(), args.remoteSim);
  if (remoteOn && !(remoteConfig.baseUrl && remoteConfig.apiKey)) {
    fail('remote commands need SCANPRO_BASE_URL and SCANPRO_API_KEY (see .env.example)');
    return 1;
  }

  // --run-flow needs the client credentials up front, so a missing .env fails now rather
  // than in the middle of the first /start.
  const flowConfig = args.runFlow ? loadConfig(env) : null;

  // The scheme whose OS handler /start launches — the stand-in for "the installed ScanPro".
  const scheme = (args.scheme ?? env.SCANPRO_URL_SCHEME ?? 'openScanPro').trim();

  // Which app the OS would launch for the scheme — the stand-in for "is ScanPro installed".
  // Cached, because the lookup shells out (~0.4 s on macOS) and a caller probing the port
  // range hits /status up to 101 times. Refreshed around a launch, where the cost is hidden
  // by an already-blocking call.
  let handlerPath = null;

  // The macOS lookup shells out to `swift`, which can take seconds on a cold toolchain, so it
  // is capped and never runs before the port is bound — the web app probing for this service
  // must not be kept waiting on a scheme lookup.
  const HANDLER_LOOKUP_TIMEOUT_MS = 15_000;

  async function refreshHandler() {
    if (args.runFlow) {
      handlerPath = 'in-process';
      return handlerPath;
    }
    try {
      const st = await Promise.race([
        schemeStatus(scheme),
        new Promise((resolveRace) => setTimeout(() => resolveRace(null), HANDLER_LOOKUP_TIMEOUT_MS)),
      ]);
      // `handler` is what LaunchServices/the registry actually resolves, which also covers an
      // installed packaged build. `appExists` only ever sees a handler made by `register`.
      handlerPath = st ? st.handler || (st.appExists ? st.appPath : null) : null;
    } catch {
      handlerPath = null; // scheme lookup unsupported on this platform
    }
    return handlerPath;
  }

  // ScanPro's own state, as this simulator models it. `running` flips once a start succeeds,
  // which is what a caller polling /status after a start would expect to see.
  const state = { installed: args.installed, running: args.running, version: options.reportedVersion };
  let uploadingScans = false;

  const service = {
    getStatus: () => ({ ...state, installed: args.installed && Boolean(handlerPath) }),
    // A log upload waits for this (remote commands).
    isUploadingScans: () => uploadingScans,

    async start({ argument, decoded }) {
      step(`/start received — ${summarizeArgument(decoded)}`);
      info('decoded argument:\n' + JSON.stringify(decoded, null, 2));

      if (!args.installed) {
        fail('ScanPro is reported as not installed — refusing to start');
        return { started: false, errorCode: 'NOT_INSTALLED', message: 'ScanPro is not installed' };
      }

      if (!args.runFlow) {
        // Launch the desktop app through the OS handler for the scheme. The launch is always
        // attempted and the OS is the judge — a cached "no handler" must not turn into a
        // refusal to even try. Answering `true` without launching anything is exactly the
        // failure that reads as "the API succeeded but nothing opened".
        step(`launching ${scheme}:// handler`);
        const result = await openWithOsHandler(`${scheme}://${argument}`);

        if (!result.ok) {
          await refreshHandler();
          const noHandler = !handlerPath || /unable to find application|no application/i.test(result.error);
          fail(`launch failed: ${result.error}`);
          return {
            started: false,
            errorCode: noHandler ? 'NO_HANDLER_REGISTERED' : 'LAUNCH_FAILED',
            message: noHandler
              ? `no application is registered for ${scheme}:// — install a packaged build or ` +
                `run \`npm run register\`, or use --run-flow to handle the payload in-process`
              : result.error,
          };
        }

        // The launcher accepted the request; confirm something is actually running before
        // telling the caller the app started.
        const confirmed = await waitForApplication(handlerPath);
        if (confirmed === false) {
          fail(`${scheme}:// handler did not come up: ${handlerPath}`);
          return {
            started: false,
            errorCode: 'LAUNCH_NOT_CONFIRMED',
            message:
              `the OS accepted the launch but no process for ${handlerPath} is running — ` +
              'the scheme is most likely bound to a stale handler; re-register it or ' +
              'reinstall the app',
          };
        }

        state.running = true;
        ok(
          `ScanPro launched via the ${scheme}:// handler${handlerPath ? ` (${handlerPath})` : ''}` +
            (confirmed === null ? ' — could not verify the process on this platform' : '')
        );
        return { started: true };
      }

      state.running = true;

      // Without --run-flow the launch is handed to the OS handler above, and whatever starts up
      // stamps and sends its own scanner.connected. Here the payload is handled in-process, so
      // this is the launch: stamp it now, and the flow sends it after the token exchange.
      const launchTelemetry = createLaunchTelemetry({
        env,
        defaults: { appVersion: options.reportedVersion, installPath: SIM_DIR, ...(remoteOn ? { stateDir: options.stateDir ?? otaStateDir } : {}) },
        log: info,
      });

      // The contract says /start blocks until ScanPro is up or has failed. Awaiting the whole
      // flow here reproduces that: the HTTP response lands only once the upload is done.
      uploadingScans = true;
      try {
        const summary = await runFlow(createConsoleReporter(), {
          config: flowConfig,
          input: { launchUrl: argument },
          fixturesDir: FIXTURES_DIR,
          launchTelemetry,
        });
        if (summary.ok) return { started: true };
        return {
          started: false,
          errorCode: 'FLOW_FAILED',
          message: summary.failures.map((f) => `${f.fileName}: ${f.error}`).join('; '),
        };
      } catch (err) {
        fail(`flow failed: ${err.message}`);
        return { started: false, errorCode: 'FLOW_ERROR', message: err.message };
      } finally {
        uploadingScans = false;
      }
    },
  };

  const result = await startScanProLocalServer({
    service,
    options,
    log: (msg) => info(msg),
    ota: {
      sim,
      stateDir: otaStateDir,
      control: args.simControl || otaSimControlEnabled(env),
      // An explicit --version is the version under test: an earlier simulated update must not
      // override it. Without the flag, what the last OTA installed is what /status reports.
      resetInstalledVersion: Boolean(args.version),
    },
    remoteSupport: remoteOn && { config: remoteConfig, sim: remoteSim },
    onRestart: (event) => {
      if (event.type === 'down') step(`OTA: service down for the update — back in ${event.delayMs} ms`);
      else if (event.type === 'up') {
        ok(`OTA: service back on ${event.url}${event.port !== event.previousPort ? ` (port changed from ${event.previousPort})` : ''}`);
      } else fail(`OTA: service could not come back — ${event.error?.message}`);
    },
  });

  if (!result.ok) {
    fail(
      `local service did not start — every port in ` +
        `${options.portRangeStart}-${options.portRangeEnd} is taken`
    );
    return 1;
  }
  if (remoteOn && !result.remoteSupport) {
    // The reason is in the log. The app carries on without; here it is what was asked for.
    fail('stopping: remote commands were switched on and did not start');
    await result.close();
    return 1;
  }

  if (args.otaReset) result.ota.reset();

  ok(`local service listening on ${result.url}`);
  for (const endpoint of result.endpoints) info(endpoint);
  info(`reporting running=${state.running} version=${result.ota.controller.decorateStatus(state).version}`);
  info(`OTA: state in ${otaStateDir}/ota; simulator switches: ${describeSim(sim)}`);
  info(
    options.allowedOrigins
      ? `CORS allowlist: ${options.allowedOrigins.join(', ')}`
      : 'CORS: echoing any Origin (set SCANPRO_LOCAL_SERVER_ORIGINS to restrict)'
  );

  // Resolve what /start would launch, without holding up the service.
  refreshHandler().then(() => {
    if (args.runFlow) {
      info('/start handles the payload in-process (--run-flow): exchange + upload, no app launch');
    } else if (handlerPath) {
      info(`/start launches the ${scheme}:// handler — ${handlerPath}`);
    } else {
      fail(
        `nothing is registered for ${scheme}:// — /start will try anyway and report the OS error. ` +
          'Install a packaged build or run `npm run register`.'
      );
    }
  });

  info('press Ctrl+C to stop');

  await new Promise((resolvePromise) => {
    const shutdown = async () => {
      info('shutting down');
      await result.close();
      resolvePromise();
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });

  return 0;
}
