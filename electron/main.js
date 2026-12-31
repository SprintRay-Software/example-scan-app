// Electron main process for the ScanPro desktop-integration simulator UI.
//
// It wraps the SAME instrumented flow the CLI runs (src/core/flow.js): the renderer
// collects config + input, the main process runs the flow with an IPC reporter that
// forwards every event (steps, decoded payload, full HTTP request/response, progress)
// to the window. It also registers the app as the OS handler for the launch URL scheme,
// so clicking "OR Scan" in the browser can open this app directly with the deep link.
//
// On startup it additionally brings up the ScanPro local HTTP service on 127.0.0.1
// (src/local-server) — the second way the web app can reach a desktop scanner. Both
// transports carry the same base64 launch payload and land in the same UI, and both stamp the
// `scanner.connected` telemetry event (src/telemetry.js) as the launch comes in — the run sends
// it once the token exchange names the doctor.
//
// The local service also simulates the app OTA of ScanPro_OTA_API.md (POST /update,
// GET /update/status): downloads are simulated by default (no 2.1 GB fetch), and the developer
// skin's OTA panel drives the simulator-only switches through the ota:* IPC below.

import { app, BrowserWindow, ipcMain, dialog, shell } from 'electron';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, join } from 'node:path';
import { readFileSync, existsSync } from 'node:fs';

import {
  normalizeBaseUrl,
  loadLocalServerConfig,
  loadOtaSimEnv,
  loadRemoteSupportConfig,
  otaSimControlEnabled,
} from '../src/config.js';
import { runFlow, decodeLaunch } from '../src/core/flow.js';
import { createReporter } from '../src/core/reporter.js';
import {
  applySimPatch,
  defaultSim,
  describeSim,
  startScanProLocalServer,
  summarizeArgument,
} from '../src/local-server/index.js';
import { parseToothConditions, DEFAULT_SCAN_FILE_TYPES, SCANPRO_SCAN_FILE_TYPES } from '../src/scan-report.js';
import { createLaunchTelemetry } from '../src/telemetry.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SIM_DIR = resolve(__dirname, '..');

// Packaged, the app tree lives inside app.asar. `fixtures/` is unpacked (see the build config)
// so the scan files are real files on disk that a stream can read.
const FIXTURES_DIR = app.isPackaged
  ? join(process.resourcesPath, 'app.asar.unpacked', 'fixtures')
  : resolve(SIM_DIR, 'fixtures');

// Which env file a run reads can be pointed elsewhere — `npm run app -- --env-file=.env.staging`
// or SCANPRO_ENV_FILE=.env.staging — so switching between environments does not mean editing or
// swapping .env. The flag is read straight off argv rather than through a parser because it has
// to be known before anything else runs; the env var exists for launches that cannot pass args
// (the OS URL scheme, a packaged app started from Finder/Explorer).
function envFileOverride() {
  const argv = process.argv.slice(1);
  const i = argv.findIndex((a) => a === '--env-file' || a.startsWith('--env-file='));
  const fromArgv =
    i === -1 ? null : argv[i].startsWith('--env-file=') ? argv[i].slice('--env-file='.length) : argv[i + 1];
  return (fromArgv ?? process.env.SCANPRO_ENV_FILE ?? '').trim() || null;
}

// In development the .env sits in the repo. A packaged app cannot have one written into its
// read-only bundle, so look beside the executable first (the natural place for a tester to
// drop one), then in the per-user data directory.
function resolveEnvFile() {
  // A relative override resolves against the repo in dev and against the executable's directory
  // in a packaged build — in both cases where the tester's own files actually sit.
  const override = envFileOverride();
  if (override) return resolve(app.isPackaged ? dirname(app.getPath('exe')) : SIM_DIR, override);

  if (!app.isPackaged) return resolve(SIM_DIR, '.env');
  const candidates = [
    join(dirname(app.getPath('exe')), '.env'),
    join(app.getPath('userData'), '.env'),
    join(process.resourcesPath, '.env'),
  ];
  return candidates.find((p) => existsSync(p)) ?? candidates[1];
}

const ENV_FILE = resolveEnvFile();

// An explicitly requested env file that is not there is a mistake worth saying out loud: the app
// would otherwise come up looking normal, with every config field empty and nothing sent anywhere.
if (envFileOverride() && !existsSync(ENV_FILE)) {
  console.warn(`[env] ${ENV_FILE} does not exist — the config fields start empty`);
}

// ---------------------------------------------------------------------------
// .env — read (never write to process.env) so the UI can prefill config fields.
// A missing or partial .env is fine; the tester can fill the fields in the UI.
// ---------------------------------------------------------------------------
function parseEnvFile(path) {
  const out = {};
  if (!existsSync(path)) return out;
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return out;
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

const ENV = parseEnvFile(ENV_FILE);
const URL_SCHEME = (ENV.SCANPRO_URL_SCHEME || 'openScanPro').trim();

function defaults() {
  return {
    // Which skin the window opens in. The demo skin is the default — this app is shown to
    // integrators far more often than it is debugged — and SCANPRO_UI_MODE=dev is the way a
    // developer machine skips it without touching the d-d-d-d-d gesture every launch. The shell
    // wins over .env here so a one-off `SCANPRO_UI_MODE=dev npm run app` does what it looks like.
    uiMode:
      (process.env.SCANPRO_UI_MODE ?? ENV.SCANPRO_UI_MODE ?? '').trim().toLowerCase() === 'dev'
        ? 'dev'
        : 'demo',
    baseUrl: ENV.SCANPRO_BASE_URL || 'https://apx.sprintray.com',
    apiKey: ENV.SCANPRO_API_KEY || '',
    clientId: ENV.SCANPRO_CLIENT_ID || '',
    clientSecret: ENV.SCANPRO_CLIENT_SECRET || '',
    urlScheme: URL_SCHEME,
    envFileFound: existsSync(ENV_FILE),
    envFilePath: ENV_FILE,
    fixtures: { upper: join(FIXTURES_DIR, 'upper.stl'), lower: join(FIXTURES_DIR, 'lower.stl') },
    // What each arch's upload is called when the developer skin's per-file field is left alone:
    // the .env's names, else this example's own. The skin prefills the field with these so the
    // name that goes on the wire is the one on screen.
    scanFileTypes: {
      upper: (ENV.SCANPRO_SCAN_FILE_TYPE_UPPER || '').trim() || DEFAULT_SCAN_FILE_TYPES.upper,
      lower: (ENV.SCANPRO_SCAN_FILE_TYPE_LOWER || '').trim() || DEFAULT_SCAN_FILE_TYPES.lower,
    },
    scanFileTypeOptions: SCANPRO_SCAN_FILE_TYPES,
  };
}

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------
let mainWindow = null;
// Whether the renderer has finished loading and can receive IPC. Tracked explicitly rather
// than read off webContents.isLoading(): loadFile() is asynchronous, so immediately after
// createWindow() the contents are not "loading" yet either, and a launch sent in that window
// of time reaches a renderer with no listeners and is lost.
let rendererReady = false;
// A launch may arrive before the renderer is ready; hold the latest one.
// Shape: { url, source, resolve } — source is 'os' (URL scheme) or 'local-server' (/start).
let pendingLaunch = null;
// The scanner.connected event stamped for the latest launch, waiting for the run that will send
// it. Shape: { url, telemetry }. Held against its launch URL so that running a *pasted* payload
// in the developer skin — which is not a launch — does not claim the real launch's event.
let pendingLaunchTelemetry = null;

function createWindow() {
  rendererReady = false;
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 900,
    minWidth: 940,
    minHeight: 620,
    title: 'ScanPro Desktop Integration Simulator',
    backgroundColor: '#0f1115',
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.loadFile(join(__dirname, 'renderer', 'index.html'));

  mainWindow.webContents.on('did-finish-load', () => {
    rendererReady = true;
    mainWindow.webContents.send('localserver:state', localServerState);

    const queued = pendingLaunch;
    pendingLaunch = null;
    if (queued) {
      mainWindow.webContents.send('launch', { url: queued.url, source: queued.source });
      // A launch that had to wait for the window still has to end up in front of the user.
      revealWindow(mainWindow);
      queued.resolve(true);
    }
  });

  mainWindow.on('closed', () => {
    rendererReady = false;
    mainWindow = null;
  });

  // Open external links in the OS browser, not inside the app.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
}

// ---------------------------------------------------------------------------
// Launch handling — the OS URL scheme (openScanPro://<base64>) and the local
// service's POST /start both end here, since they carry the same payload.
// ---------------------------------------------------------------------------

// Put the window in front of whatever the user is looking at.
//
// `win.focus()` on its own is not enough, and the gap is invisible in testing because it only
// shows up when the app is NOT the frontmost one — exactly the situation a launch arrives in.
// On macOS a background app has to activate itself first, otherwise the window is raised only
// within that app and stays behind the frontmost one; with every window closed the app is also
// off the dock's active state. On Windows the OS refuses a focus steal from a background
// process and just flashes the taskbar button, so the window has to be raised explicitly.
function revealWindow(win) {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  if (process.platform === 'darwin') {
    app.dock?.show();
    // app.hide() (how the demo skin steps back to the browser) hides the whole application, and
    // showing one of its windows does not undo that — app.show() is its counterpart. Without
    // this, the launch after a return never puts the window back on screen.
    app.show();
    app.focus({ steal: true });
  }
  win.moveTop();
  win.focus();
}

// How long a launch waits for a freshly created window to finish loading before it is
// reported as failed. /start blocks on this, so it needs a bound.
const LAUNCH_TIMEOUT_MS = 30_000;

/**
 * Hand a launch payload to the window, creating and revealing it as needed.
 * @returns {Promise<boolean>} true once the renderer has actually received it
 */
function deliverLaunch(url, source = 'os') {
  if (!url) return Promise.resolve(false);

  // Every launch — either transport, window already open or not — is a scanner arriving at a
  // case, so each one stamps its own scanner.connected here, at the moment it arrived. Nothing
  // is sent yet: the event needs the doctor's id, which exists only once the run has exchanged
  // this launch's code, so the send rides along with the flow (see runFlow).
  pendingLaunchTelemetry = {
    url,
    telemetry: createLaunchTelemetry({
      env: { ...process.env, ...ENV },
      defaults: {
        appVersion: app.getVersion(),
        installPath: app.isPackaged ? dirname(app.getPath('exe')) : SIM_DIR,
        stateDir: app.getPath('userData'),
      },
      log: (msg) => console.log(`[telemetry] ${msg} (launch via ${source})`),
    }),
  };
  console.log(`[telemetry] scanner.connected stamped for the launch via ${source}`);

  if (mainWindow && rendererReady) {
    mainWindow.webContents.send('launch', { url, source });
    revealWindow(mainWindow);
    return Promise.resolve(true);
  }

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (pendingLaunch?.resolve === settle) pendingLaunch = null;
      resolve(false);
    }, LAUNCH_TIMEOUT_MS);

    function settle(ok) {
      clearTimeout(timer);
      resolve(ok);
    }

    pendingLaunch = { url, source, resolve: settle };
    // Only build the window once Electron is ready. A cold launch through the URL scheme
    // delivers open-url BEFORE whenReady on macOS, and constructing a BrowserWindow at that
    // point throws and takes the process down — the app dies on the very launch it was
    // started for. When it is not ready yet, whenReady creates the window and did-finish-load
    // flushes this queued launch.
    if (app.isReady() && !mainWindow) createWindow();
  });
}

// Pull the first custom-scheme URL out of a process argv (Windows/Linux launch path).
function deepLinkFromArgv(argv) {
  return argv.find((a) => typeof a === 'string' && a.startsWith(`${URL_SCHEME}://`)) || null;
}

// Single-instance: a second launch (e.g. the OS opening the scheme) forwards its argv here.
//
// Not on macOS. There, requestSingleInstanceLock() validates code signatures, and for a build
// that is not signed with a Developer ID it cannot read the task port of the launching process
// when that process is launchd:
//
//   ERROR:electron/shell/common/mac/codesign_util.cc:79] task_name_for_pid: (os/kern) failure (5)
//
// The call then returns false, the app takes itself for a second instance and quits — so every
// launch from Finder, from the URL scheme, or from the local service's /start dies within a
// second, while running the binary from a terminal (parent = the shell) works fine. The lock
// buys nothing here anyway: LaunchServices already keeps one instance per bundle and delivers
// a repeat launch to it as open-url.
const gotLock = process.platform === 'darwin' || app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    deliverLaunch(deepLinkFromArgv(argv));
  });

  // macOS delivers the scheme via open-url.
  app.on('open-url', (event, url) => {
    event.preventDefault();
    deliverLaunch(url);
  });

  app.whenReady().then(() => {
    // Make this app the OS handler for the launch scheme. In dev (`electron .`) macOS
    // registration is best-effort; a packaged build registers reliably. Pasting a launch
    // URL into the UI works regardless.
    try {
      app.setAsDefaultProtocolClient(URL_SCHEME);
    } catch {
      // non-fatal
    }

    createWindow();

    // First-launch deep link on Windows/Linux arrives in the initial argv. It goes through
    // deliverLaunch like every other launch — queued behind the window that is still loading,
    // reported to telemetry, and revealed once the renderer is ready.
    if (process.platform !== 'darwin') {
      deliverLaunch(deepLinkFromArgv(process.argv));
    }

    // The local service comes up alongside the window, never in front of it: a failure to
    // bind must not keep the app from starting, so this is deliberately not awaited.
    startLocalService();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', (event) => {
  const server = localServer;
  localServer = null;
  const closed = server?.close().catch(() => {});
  // A remote command that is running gets its few seconds to be handed back; then the app quits.
  if (server?.remoteSupport) {
    event.preventDefault();
    closed.finally(() => app.quit());
  }
});

// ---------------------------------------------------------------------------
// Local HTTP service (127.0.0.1) — the transport the web app probes when it does not
// want to go through the OS URL scheme. Here the Electron app itself plays ScanPro, so
// /status reports this app's state and /start focuses the window with the payload loaded.
// ---------------------------------------------------------------------------
let localServer = null;
let localServerState = { enabled: true, status: 'starting' };
// The OTA simulator switches. Created once and kept for the app's lifetime, so they outlive the
// simulated service restarts. Simulated download by default — see sim.js; SCANPRO_OTA_* in the
// .env and the developer skin's OTA panel change them.
const otaSim = defaultSim();
try {
  applySimPatch(otaSim, loadOtaSimEnv({ ...process.env, ...ENV }));
} catch (err) {
  console.warn(`[local-server] ignoring SCANPRO_OTA_* settings: ${err.message}`);
}

function setLocalServerState(next) {
  localServerState = next;
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('localserver:state', localServerState);
  }
}

function localServiceLog(msg) {
  console.log(`[local-server] ${msg}`);
}

let uploadingScans = false; // a remote log upload waits for this

const scanProService = {
  isUploadingScans: () => uploadingScans,
  // The example app IS the "installed ScanPro" here; it is running whenever a window exists.
  getStatus: () => ({
    installed: true,
    running: BrowserWindow.getAllWindows().length > 0,
    version: app.getVersion(),
  }),

  async start({ argument, decoded }) {
    localServiceLog(`/start — ${summarizeArgument(decoded)}`);
    // "Starting ScanPro" for this app means: have a window, put it in front of the user, and
    // hand it the payload. Awaiting that is what makes the response honest — the contract's
    // blocking /start must not answer `true` while nothing has appeared on screen.
    const started = await deliverLaunch(`${URL_SCHEME}://${argument}`, 'local-server');
    if (!started) {
      localServiceLog('/start — window did not become ready in time');
      return {
        started: false,
        errorCode: 'WINDOW_NOT_READY',
        message: `the app window did not finish loading within ${LAUNCH_TIMEOUT_MS} ms`,
      };
    }
    return { started: true };
  },
};

async function startLocalService() {
  const options = loadLocalServerConfig(
    { ...process.env, ...ENV },
    {
      appVersion: app.getVersion(),
      installPath: app.isPackaged ? dirname(app.getPath('exe')) : SIM_DIR,
      stateDir: app.getPath('userData'),
    }
  );

  if (!options.enabled) {
    localServiceLog('disabled by SCANPRO_LOCAL_SERVER=0');
    setLocalServerState({ enabled: false, status: 'disabled' });
    return;
  }

  let remote = { enabled: false };
  try {
    remote = loadRemoteSupportConfig({ ...process.env, ...ENV });
  } catch (err) {
    localServiceLog(`remote commands stay off: ${err.message}`);
  }

  const result = await startScanProLocalServer({
    service: scanProService,
    options,
    log: localServiceLog,
    ota: {
      sim: otaSim,
      stateDir: options.stateDir,
      control: otaSimControlEnabled({ ...process.env, ...ENV }),
    },
    remoteSupport: remote.enabled && { config: remote },
    // The window stays; only the HTTP service is "replaced" by the simulated update. The server
    // chip follows it down and back up, port change included.
    onRestart: (event) => {
      if (event.type === 'down') {
        setLocalServerState({ ...localServerState, status: 'restarting', previousPort: event.previousPort });
      } else if (event.type === 'up') {
        setLocalServerState({ enabled: true, status: 'listening', port: event.port, url: event.url, endpoints: localServer?.endpoints ?? [] });
      } else {
        setLocalServerState({ enabled: true, status: 'failed', error: event.error?.message ?? 'restart failed' });
      }
    },
  });

  if (result.ok) {
    localServer = result;
    localServiceLog(`listening on ${result.url}`);
    localServiceLog(`OTA simulator switches: ${describeSim(otaSim)}`);
    setLocalServerState({
      enabled: true,
      status: 'listening',
      port: result.port,
      url: result.url,
      endpoints: result.endpoints,
    });
  } else {
    setLocalServerState({
      enabled: true,
      status: 'failed',
      error: result.error.message,
      portRangeStart: options.portRangeStart,
      portRangeEnd: options.portRangeEnd,
      telemetrySent: Boolean(result.telemetry?.ok),
    });
  }
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------
ipcMain.handle('defaults:get', () => defaults());

ipcMain.handle('localserver:get', () => localServerState);

// ---- OTA simulator panel (developer skin). Simulator switches only — none of this is contract.
function otaSnapshot() {
  const ota = localServer?.ota;
  if (!ota) return { available: false, sim: otaSim };
  const base = scanProService.getStatus();
  return {
    available: true,
    ...ota.snapshot(),
    scanPro: ota.controller ? ota.controller.decorateStatus(base) : base,
    stateDir: ota.stateDir,
  };
}

ipcMain.handle('ota:get', () => otaSnapshot());

ipcMain.handle('ota:patch', (_event, patch) => {
  try {
    if (localServer?.ota) localServer.ota.patch(patch);
    else applySimPatch(otaSim, patch);
    return { ok: true, snapshot: otaSnapshot() };
  } catch (err) {
    return { ok: false, error: err.message, snapshot: otaSnapshot() };
  }
});

ipcMain.handle('ota:reset', () => {
  localServer?.ota?.reset();
  return otaSnapshot();
});

ipcMain.handle('scheme:status', () => ({
  scheme: URL_SCHEME,
  isDefault: app.isDefaultProtocolClient(URL_SCHEME),
}));

ipcMain.handle('scheme:setDefault', () => {
  try {
    app.setAsDefaultProtocolClient(URL_SCHEME);
  } catch {
    // non-fatal
  }
  return { scheme: URL_SCHEME, isDefault: app.isDefaultProtocolClient(URL_SCHEME) };
});

ipcMain.handle('payload:decode', (_event, launchUrl) => {
  try {
    return { ok: true, ...decodeLaunch(launchUrl) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('file:pick', async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose a scan file to upload',
    properties: ['openFile'],
    filters: [
      { name: 'Scans', extensions: ['stl', 'ply', 'obj', 'dcm', 'zip'] },
      { name: 'All files', extensions: ['*'] },
    ],
  });
  if (res.canceled || res.filePaths.length === 0) return { canceled: true };
  return { canceled: false, path: res.filePaths[0] };
});

// The demo skin renders the bundled arches in a WebGL view. The renderer is a file:// page
// under a strict CSP and cannot read them itself, so the bytes come across IPC.
ipcMain.handle('fixture:read', (_event, arch) => {
  const name = arch === 'lower' ? 'lower.stl' : 'upper.stl';
  try {
    // Uint8Array survives the structured clone; a Buffer would arrive as one anyway.
    return { ok: true, bytes: new Uint8Array(readFileSync(join(FIXTURES_DIR, name))) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// "Return to the browser" — what a desktop scanner app does once the case is on its way: get
// out of the way so whatever the doctor came from is in front again. Hiding the app (macOS) or
// minimizing the window (Windows/Linux) is what actually puts the previous app back on top;
// the next launch reveals this one again through revealWindow().
ipcMain.handle('window:hide', () => {
  if (process.platform === 'darwin') app.hide();
  else mainWindow?.minimize();
  return true;
});

ipcMain.handle('flow:run', async (event, params) => {
  const { config: rawConfig, input } = params;
  const config = {
    baseUrl: normalizeBaseUrl(rawConfig.baseUrl),
    apiKey: String(rawConfig.apiKey || '').trim(),
    clientId: String(rawConfig.clientId || '').trim(),
    clientSecret: String(rawConfig.clientSecret || '').trim(),
    // The integration's scan vocabulary comes from the .env: it belongs to the integration
    // rather than to a run. The scan mode has no UI field; the per-file scan type does (the
    // developer skin's Upload panel), and rides on `input` below as a per-run override on top
    // of these. Unset is fine — the flow falls back to this example's own default names.
    scanMode: (ENV.SCANPRO_SCAN_MODE || '').trim() || undefined,
    scanFileTypes: {
      upper: (ENV.SCANPRO_SCAN_FILE_TYPE_UPPER || '').trim() || undefined,
      lower: (ENV.SCANPRO_SCAN_FILE_TYPE_LOWER || '').trim() || undefined,
    },
    // Same reasoning: how many uploads run at once is a property of the install, not of a run,
    // so it comes from the .env and has no UI field. Unset falls back to the flow's default.
    uploadConcurrency: (ENV.SCANPRO_UPLOAD_CONCURRENCY || '').trim() || undefined,
  };

  const send = (type, payload) => {
    if (!event.sender.isDestroyed()) event.sender.send('flow:event', { type, payload });
  };

  // An IPC reporter: forward every flow event to the renderer verbatim.
  const reporter = createReporter({
    phase: (stage, status, detail) => send('phase', { stage, status, detail }),
    step: (msg) => send('step', { msg }),
    ok: (msg) => send('ok', { msg }),
    fail: (msg) => send('fail', { msg }),
    info: (msg) => send('info', { msg }),
    payload: (p) => send('payload', p),
    httpStart: (p) => send('httpStart', p),
    httpEnd: (p) => send('httpEnd', p),
    httpError: (p) => send('httpError', p),
    progress: (p) => send('progress', p),
    result: (p) => send('result', p),
  });

  // This run carries the launch's telemetry only when it is running that same launch payload.
  const launchUrl = String(input?.launchUrl ?? '').trim();
  const launchTelemetry =
    launchUrl && pendingLaunchTelemetry?.url?.trim() === launchUrl ? pendingLaunchTelemetry.telemetry : null;

  // The tooth-condition picker sends its value as the same `<tooth>=<condition>` string the CLI's
  // --tooth-condition takes, so both paths validate through the one parser in scan-report.js and
  // no Map has to survive the IPC hop. The UI can only produce valid pairs; parsing here is what
  // makes that true rather than assumed.
  let toothConditions = null;
  try {
    const picked = String(input?.toothConditionList ?? '').trim();
    if (picked) toothConditions = parseToothConditions(picked, 'tooth conditions');
  } catch (err) {
    send('fail', { msg: err.message });
    return { ok: false, error: err.message };
  }

  // The per-file scan type is free text; a blank field means "not overridden", so it must reach
  // the flow as undefined for the .env / built-in fallback to apply, never as ''.
  const scanTypeOverride = (value) => String(value ?? '').trim() || undefined;

  uploadingScans = true;
  try {
    const summary = await runFlow(reporter, {
      config,
      input: {
        ...input,
        toothConditions,
        upperScanFileType: scanTypeOverride(input?.upperScanFileType),
        lowerScanFileType: scanTypeOverride(input?.lowerScanFileType),
      },
      fixturesDir: FIXTURES_DIR,
      launchTelemetry,
    });
    return { ok: true, summary };
  } catch (err) {
    send('fail', { msg: err.message });
    return { ok: false, error: err.message };
  } finally {
    uploadingScans = false;
  }
});
