// The app-OTA simulation end to end over real HTTP: a local package server stands in for the CDN
// (no internet), the local service runs on a throw-away port range and state dir, and every
// assertion is made through the same routes the Scan tab calls.

import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer, request } from 'node:http';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadOtaSimEnv } from '../src/config.js';
import { applySimPatch, defaultSim, startScanProLocalServer } from '../src/local-server/index.js';
import { OTA_EVENTS, reportServiceEvent } from '../src/telemetry.js';

// A range of its own, well clear of 29083–29183, so a running app on this machine does not interfere.
const RANGE = { portRangeStart: 39291, portRangeEnd: 39340 };
const FROM = '1.0.44.9';
const TO = '1.0.45.0';
// The web makes one sessionId per update and sends it with every POST /update of that update.
const SESSION = '0b0e7a52-6c1f-4e0c-9a54-3f2d6f1f8a11';
const E = OTA_EVENTS;

// ---------------------------------------------------------------------------
// The package source
// ---------------------------------------------------------------------------
const PACKAGE = randomBytes(256 * 1024);
const PACKAGE_MD5 = createHash('md5').update(PACKAGE).digest('hex');
let pkgServer;
let pkgBase;

before(async () => {
  pkgServer = createServer((req, res) => {
    if (req.url.startsWith('/ScanOS_')) {
      // In 16 KB pieces, like a CDN over a real link — one 256 KB write would arrive as a single
      // chunk on loopback and the progress would jump straight from 0 to 100.
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': PACKAGE.length });
      let offset = 0;
      res.on('error', () => {}); // the downloader may hang up mid-file (a killed service)
      const pump = () => {
        if (res.destroyed) return;
        if (offset >= PACKAGE.length) return res.end();
        res.write(PACKAGE.subarray(offset, offset + 16 * 1024));
        offset += 16 * 1024;
        setImmediate(pump);
      };
      pump();
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((r) => pkgServer.listen(0, '127.0.0.1', r));
  pkgBase = `http://127.0.0.1:${pkgServer.address().port}`;
});

after(() => pkgServer.close());

const pkg = (over = {}) => ({ version: TO, url: `${pkgBase}/ScanOS_${TO}.exe`, md5: PACKAGE_MD5, ...over });

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------
// Every switch goes through applySimPatch, the same validation the CLI, the panel and /_sim use.
function fastSim(over = {}) {
  return applySimPatch(defaultSim(), {
    downloadMode: 'real',
    allowHttpPackageUrl: true,
    downloadBytesPerSec: 0,
    verifyMs: 20,
    installMs: 40,
    restartingHoldMs: 100,
    restartDelayMs: 150,
    ...over,
  });
}

async function startService({ stateDir, sim = fastSim(), scanPro = {}, control = true } = {}) {
  const dir = stateDir ?? mkdtempSync(join(tmpdir(), 'ota-test-'));
  const events = [];
  const state = { installed: true, running: false, version: FROM, ...scanPro };
  const srv = await startScanProLocalServer({
    service: { getStatus: () => ({ ...state }), start: () => ({ started: true }) },
    options: { ...RANGE, stateDir: dir },
    ota: { sim, stateDir: dir, control, emitTelemetry: (name, data, opts) => events.push({ name, data, opts }) },
  });
  assert.equal(srv.ok, true);
  return { srv, dir, events, state, sim };
}

// node:http with no agent, i.e. a fresh connection per call. fetch() pools keep-alive sockets per
// origin, and since every test reuses the same port, a pooled socket from the previous (closed)
// server would surface as ECONNRESET — and a pooled socket is not what a restarted service sees anyway.
function rawRequest(port, method, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
    const req = request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: `/scanpro/v1${path}`,
        agent: false,
        headers: { ...(payload !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}), ...headers },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
      }
    );
    req.on('error', reject);
    req.end(payload);
  });
}

async function call(srv, method, path, body, headers = {}) {
  const res = await rawRequest(srv.port, method, path, body, headers);
  return { status: res.status, headers: res.headers, body: res.text ? JSON.parse(res.text) : null };
}

// POST /update as the Scan tab sends it: with the update's sessionId, unless the body sets its own.
const post = (srv, body) =>
  call(srv, 'POST', '/update', body && typeof body === 'object' && !('sessionId' in body) ? { ...body, sessionId: SESSION } : body);
// POST /update exactly as given — for the requests that leave sessionId out.
const postRaw = (srv, body) => call(srv, 'POST', '/update', body);
const status = async (srv) => (await call(srv, 'GET', '/update/status')).body;

// Contract §4.6: what the eventData of each update event must and may hold, and nothing else.
const EVENT_FIELDS = {
  [E.downloadStarted]: { required: ['toVersion'], optional: ['fromVersion'] },
  [E.installStarted]: { required: ['toVersion'], optional: ['fromVersion'] },
  [E.downloadPaused]: { required: ['toVersion'], optional: ['reason'] },
  [E.downloadResumed]: { required: ['toVersion'], optional: [] },
  [E.downloadCompleted]: { required: ['toVersion', 'result'], optional: ['errorCode', 'durationMs', 'downloadedBytes', 'httpStatus'] },
  [E.installCompleted]: { required: ['toVersion', 'result'], optional: ['errorCode', 'durationMs', 'exitCode'] },
};
const INT_FIELDS = ['durationMs', 'downloadedBytes', 'httpStatus', 'exitCode'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/;

function assertContractEvent({ name, data, opts }) {
  const fields = EVENT_FIELDS[name];
  const at = `${name} ${JSON.stringify(data)}`;
  assert.ok(fields, `${name} is not one of the six update events`);
  for (const key of fields.required) assert.ok(typeof data[key] === 'string' && data[key] !== '', `${key} is required: ${at}`);
  for (const [key, value] of Object.entries(data)) {
    assert.ok(fields.required.includes(key) || fields.optional.includes(key), `${key} is not in the contract's table: ${at}`);
    assert.ok(value !== null && value !== undefined, `${key} is left out when there is no value, never null: ${at}`);
    if (INT_FIELDS.includes(key)) assert.ok(Number.isInteger(value) && value >= 0, `${key} is an integer: ${at}`);
  }
  if ('result' in data) {
    assert.ok(['success', 'failed'].includes(data.result), at);
    assert.equal('errorCode' in data, data.result === 'failed', `errorCode goes with a failure, and only with one: ${at}`);
  }
  const severity = name === E.downloadPaused ? 'warning' : data.result === 'failed' ? 'error' : 'info';
  assert.equal(opts.severity, severity, `severity of ${at}`);
  assert.match(opts.sessionId, UUID, `sessionId of ${at}`);
  assert.match(opts.occurredAt, ISO_WITH_OFFSET, `occurredAt of ${at}`);
}

// The event names in the order they were sent. Every event read this way is checked against the contract.
const names = (events) => {
  events.forEach(assertContractEvent);
  return events.map((e) => e.name);
};
// eventData without its duration, which no test can pin to a value.
const timed = ({ durationMs, ...rest }) => {
  assert.ok(Number.isInteger(durationMs) && durationMs >= 0, `durationMs ${durationMs}`);
  return rest;
};

// Poll /update/status like the Scan tab does, riding out the restart window.
async function waitForPhase(srv, phases, timeoutMs = 5000) {
  const want = [].concat(phases);
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      if (srv.port) {
        last = await status(srv);
        if (want.includes(last.phase)) return last;
      }
    } catch {
      // the service is down while it is being replaced — expected, keep polling
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.fail(`timed out waiting for ${want.join('|')}; last status ${JSON.stringify(last)}`);
}

const packageFiles = (dir) => {
  const d = join(dir, 'ota', 'packages', 'app');
  return existsSync(d) ? readdirSync(d) : [];
};

async function download(srv, p = pkg()) {
  const res = await post(srv, { action: 'download', target: 'app', package: p });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return waitForPhase(srv, ['downloaded', 'failed']);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
describe('happy path', () => {
  test('download → downloaded → install → completed, and /status reports the new version', async () => {
    const { srv, dir, events } = await startService();
    try {
      assert.deepEqual(await status(srv), {
        action: null, target: null, sessionId: null, phase: 'idle', percent: null, fromVersion: null,
        toVersion: null, startedAt: null, updatedAt: null, error: null,
      });

      const dl = await post(srv, { action: 'download', target: 'app', package: pkg() });
      assert.deepEqual(dl.body, { action: 'download', target: 'app', sessionId: SESSION, phase: 'downloading', fromVersion: FROM, toVersion: TO });

      const done = await waitForPhase(srv, ['downloaded', 'failed']);
      assert.equal(done.phase, 'downloaded');
      assert.equal(done.percent, 100);
      assert.equal(done.sessionId, SESSION);
      assert.match(done.startedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}[+-]\d\d:\d\d$/);
      assert.equal(packageFiles(dir).length, 1);

      const inst = await post(srv, { action: 'install', target: 'app', package: pkg() });
      assert.deepEqual(inst.body, { action: 'install', target: 'app', sessionId: SESSION, phase: 'verifying', fromVersion: FROM, toVersion: TO });

      await waitForPhase(srv, 'restarting');
      const completed = await waitForPhase(srv, ['completed', 'failed']);
      assert.equal(completed.phase, 'completed', JSON.stringify(completed));
      assert.equal(completed.percent, 100);
      assert.equal(completed.fromVersion, FROM);
      assert.equal(completed.toVersion, TO);
      assert.equal(completed.sessionId, SESSION);

      const st = await call(srv, 'GET', '/status');
      assert.equal(st.body.version, TO);
      assert.equal(packageFiles(dir).length, 0, 'a successful install deletes the package');

      // One update, four step events, all under the sessionId the web sent (§4.6). The last one is
      // sent by the new service after the restart, from the sessionId it found on disk.
      assert.deepEqual(names(events), [E.downloadStarted, E.downloadCompleted, E.installStarted, E.installCompleted]);
      for (const e of events) {
        assert.equal(e.opts.sessionId, SESSION, e.name);
        assert.equal('target' in e.data, false, `${e.name}: eventData carries no target`);
      }
      assert.deepEqual(events[0].data, { toVersion: TO, fromVersion: FROM });
      assert.deepEqual(timed(events[1].data), { toVersion: TO, result: 'success', downloadedBytes: PACKAGE.length });
      assert.deepEqual(events[2].data, { toVersion: TO, fromVersion: FROM });
      assert.deepEqual(timed(events[3].data), { toVersion: TO, result: 'success' });
      assert.ok(events[3].data.durationMs >= 150, 'the install duration spans the restart');
      assert.deepEqual(events.map((e) => e.opts.severity), ['info', 'info', 'info', 'info']);
      // app.version of each batch is the version of the service that sends it: the new one only
      // for the event the restarted service sends.
      assert.deepEqual(events.map((e) => e.opts.appVersion), [FROM, FROM, FROM, TO]);
    } finally {
      await srv.close();
    }
  });

  test('the same package already downloaded answers phase = downloaded at once', async () => {
    const { srv } = await startService();
    try {
      await download(srv);
      const again = await post(srv, { action: 'download', target: 'app', package: pkg() });
      assert.equal(again.status, 200);
      assert.equal(again.body.phase, 'downloaded');
      assert.equal((await status(srv)).phase, 'downloaded');
    } finally {
      await srv.close();
    }
  });

  test('simulated download mode needs no network', async () => {
    const sim = fastSim({ downloadMode: 'simulated', allowHttpPackageUrl: false, simulatedSizeBytes: 1000, downloadBytesPerSec: 5000 });
    const { srv, dir } = await startService({ sim });
    try {
      const done = await download(srv, { version: TO, url: 'https://cdn.invalid/ScanOS_1.0.45.0.exe', md5: PACKAGE_MD5 });
      assert.equal(done.phase, 'downloaded');
      assert.equal(packageFiles(dir).length, 1, 'a placeholder package is on disk');
    } finally {
      await srv.close();
    }
  });
});

describe('verification and retention', () => {
  test('MD5 mismatch fails with E_VERIFY_FAILED and deletes the file', async () => {
    const { srv, dir } = await startService();
    try {
      const done = await download(srv, pkg({ md5: '0'.repeat(32) }));
      assert.equal(done.phase, 'failed');
      assert.equal(done.error.code, 'E_VERIFY_FAILED');
      assert.equal(packageFiles(dir).length, 0);
    } finally {
      await srv.close();
    }
  });

  test('a package that changed on disk fails the install verification', async () => {
    const { srv, dir } = await startService();
    try {
      await download(srv);
      writeFileSync(join(dir, 'ota', 'packages', 'app', packageFiles(dir)[0]), 'tampered');
      await post(srv, { action: 'install', target: 'app', package: pkg() });
      const st = await waitForPhase(srv, ['failed', 'completed']);
      assert.equal(st.error.code, 'E_VERIFY_FAILED');
      assert.equal(packageFiles(dir).length, 0);
    } finally {
      await srv.close();
    }
  });

  test('E_PACKAGE_NOT_DOWNLOADED when the install package differs from the downloaded one', async () => {
    const { srv } = await startService();
    try {
      const none = await post(srv, { action: 'install', target: 'app', package: pkg() });
      assert.equal(none.status, 400);
      assert.equal(none.body.error.code, 'E_PACKAGE_NOT_DOWNLOADED');

      await download(srv);
      for (const other of [pkg({ version: '1.0.46.0' }), pkg({ md5: null }), pkg({ url: `${pkgBase}/ScanOS_other.exe` })]) {
        const res = await post(srv, { action: 'install', target: 'app', package: other });
        assert.equal(res.body.error.code, 'E_PACKAGE_NOT_DOWNLOADED', JSON.stringify(other));
      }
      // MD5 compares case-insensitively (§4.3): the same package in upper case is still the same.
      const upper = await post(srv, { action: 'install', target: 'app', package: pkg({ md5: PACKAGE_MD5.toUpperCase() }) });
      assert.equal(upper.status, 200);
      await waitForPhase(srv, ['completed', 'failed']);
    } finally {
      await srv.close();
    }
  });

  test('a refused POST leaves the last status alone', async () => {
    const { srv } = await startService();
    try {
      await download(srv);
      const before = await status(srv);
      await post(srv, { action: 'install', target: 'app', package: pkg({ version: '1.0.46.0' }) });
      assert.deepEqual(await status(srv), before);
    } finally {
      await srv.close();
    }
  });
});

describe('request errors', () => {
  test('E_INVALID_ARGUMENT for every malformed request', async () => {
    const { srv } = await startService({ sim: fastSim({ allowHttpPackageUrl: false }) });
    try {
      const bad = [
        'not json',
        { action: 'upgrade', target: 'app', package: pkg() },
        { action: 'download', target: 'scanner', package: pkg() },
        { action: 'download', target: 'app' },
        { action: 'download', target: 'app', package: { url: 'https://x/y.exe' } },
        { action: 'download', target: 'app', package: { version: TO, url: '' } },
        { action: 'download', target: 'app', package: { version: TO, url: '/relative.exe' } },
        { action: 'download', target: 'app', package: { version: TO, url: 'http://cdn.example.com/a.exe' } },
        { action: 'download', target: 'app', package: { version: TO, url: 'https://cdn.example.com/a.exe', md5: 'abc' } },
      ];
      for (const body of bad) {
        const res = await post(srv, body);
        assert.equal(res.status, 400, JSON.stringify(body));
        assert.equal(res.body.error.code, 'E_INVALID_ARGUMENT', JSON.stringify(body));
        assert.equal(typeof res.body.error.message, 'string');
      }
    } finally {
      await srv.close();
    }
  });

  test('target = firmware is not simulated: E_UPDATE_UNSUPPORTED', async () => {
    const { srv } = await startService();
    try {
      for (const action of ['download', 'install']) {
        const res = await post(srv, { action, target: 'firmware', package: pkg() });
        assert.equal(res.status, 400);
        assert.equal(res.body.error.code, 'E_UPDATE_UNSUPPORTED');
      }
    } finally {
      await srv.close();
    }
  });

  test('E_SCAN_NOT_INSTALLED, E_UPDATE_UNSUPPORTED, E_ALREADY_UP_TO_DATE', async () => {
    const a = await startService({ scanPro: { installed: false } });
    try {
      assert.equal((await post(a.srv, { action: 'download', target: 'app', package: pkg() })).body.error.code, 'E_SCAN_NOT_INSTALLED');
    } finally {
      await a.srv.close();
    }

    const b = await startService({ sim: fastSim({ unsupported: true }) });
    try {
      assert.equal((await post(b.srv, { action: 'download', target: 'app', package: pkg() })).body.error.code, 'E_UPDATE_UNSUPPORTED');
    } finally {
      await b.srv.close();
    }

    const c = await startService({ scanPro: { version: '1.0.45' } }); // 1.0.45 = 1.0.45.0
    try {
      const res = await post(c.srv, { action: 'download', target: 'app', package: pkg() });
      assert.equal(res.body.error.code, 'E_ALREADY_UP_TO_DATE');
    } finally {
      await c.srv.close();
    }
  });

  test('E_UPDATE_IN_PROGRESS while a step runs', async () => {
    const { srv } = await startService({ sim: fastSim({ downloadBytesPerSec: 256 * 1024 }) });
    try {
      await post(srv, { action: 'download', target: 'app', package: pkg() });
      for (const body of [
        { action: 'download', target: 'app', package: pkg() },
        { action: 'install', target: 'app', package: pkg() },
        { action: 'download', target: 'firmware', package: pkg() }, // refused anyway, but not as in-progress
      ]) {
        const res = await post(srv, body);
        assert.equal(res.status, 400);
        assert.equal(res.body.error.code, body.target === 'firmware' ? 'E_UPDATE_UNSUPPORTED' : 'E_UPDATE_IN_PROGRESS');
      }
      assert.equal((await waitForPhase(srv, ['downloaded', 'failed'], 8000)).phase, 'downloaded');
    } finally {
      await srv.close();
    }
  });

  test('E_SCAN_ALREADY_RUNNING on install; download works while running', async () => {
    const { srv, state } = await startService({ scanPro: { running: true } });
    try {
      assert.equal((await download(srv)).phase, 'downloaded');
      const res = await post(srv, { action: 'install', target: 'app', package: pkg() });
      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, 'E_SCAN_ALREADY_RUNNING');

      state.running = false;
      assert.equal((await post(srv, { action: 'install', target: 'app', package: pkg() })).status, 200);
      assert.equal((await waitForPhase(srv, ['completed', 'failed'])).phase, 'completed');
    } finally {
      await srv.close();
    }
  });

  test('CORS preflight for POST /update passes, Private Network Access included', async () => {
    const { srv } = await startService();
    try {
      const res = await rawRequest(srv.port, 'OPTIONS', '/update', undefined, {
        Origin: 'https://designservice.sprintray.com',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type',
        'Access-Control-Request-Private-Network': 'true',
      });
      assert.equal(res.status, 204);
      assert.equal(res.headers['access-control-allow-origin'], 'https://designservice.sprintray.com');
      assert.match(res.headers['access-control-allow-methods'], /POST/);
      assert.equal(res.headers['access-control-allow-headers'], 'content-type');
      assert.equal(res.headers['access-control-allow-private-network'], 'true');
    } finally {
      await srv.close();
    }
  });
});

describe('persistence and the service being replaced', () => {
  test('a downloaded package survives a restart of the service and can be installed', async () => {
    const first = await startService();
    await download(first.srv);
    await first.srv.close();

    const second = await startService({ stateDir: first.dir });
    try {
      const st = await status(second.srv);
      assert.equal(st.phase, 'downloaded');
      assert.equal(st.toVersion, TO);
      assert.equal((await post(second.srv, { action: 'install', target: 'app', package: pkg() })).status, 200);
      assert.equal((await waitForPhase(second.srv, ['completed', 'failed'])).phase, 'completed');
    } finally {
      await second.srv.close();
    }
  });

  test('a service killed mid-install comes back failed with E_INSTALL_FAILED and keeps the package', async () => {
    const first = await startService({ sim: fastSim({ installMs: 5000 }) });
    await download(first.srv);
    await post(first.srv, { action: 'install', target: 'app', package: pkg() });
    await waitForPhase(first.srv, 'installing');
    await first.srv.close();

    const second = await startService({ stateDir: first.dir });
    try {
      const st = await status(second.srv);
      assert.equal(st.phase, 'failed');
      assert.equal(st.error.code, 'E_INSTALL_FAILED');
      assert.equal(st.sessionId, SESSION);
      assert.equal(packageFiles(first.dir).length, 1);
      // The new service reports the failed install under the sessionId it found on disk.
      assert.deepEqual(names(second.events), [E.installCompleted]);
      assert.deepEqual(timed(second.events[0].data), { toVersion: TO, result: 'failed', errorCode: 'E_INSTALL_FAILED' });
      assert.equal(second.events[0].opts.sessionId, SESSION);
    } finally {
      await second.srv.close();
    }
  });

  test('a service killed mid-download comes back failed with E_DOWNLOAD_FAILED under interruptedDownload=fail', async () => {
    const first = await startService({ sim: fastSim({ downloadBytesPerSec: 64 * 1024, interruptedDownload: 'fail' }) });
    await post(first.srv, { action: 'download', target: 'app', package: pkg() });
    await waitForPhase(first.srv, 'downloading');
    await first.srv.close();

    const second = await startService({ stateDir: first.dir, sim: fastSim({ interruptedDownload: 'fail' }) });
    try {
      const st = await status(second.srv);
      assert.equal(st.phase, 'failed');
      assert.equal(st.error.code, 'E_DOWNLOAD_FAILED');
      assert.equal(packageFiles(first.dir).length, 0);
      assert.deepEqual(names(second.events), [E.downloadCompleted]);
      assert.deepEqual(timed(second.events[0].data), { toVersion: TO, result: 'failed', errorCode: 'E_DOWNLOAD_FAILED' });
      assert.equal(second.events[0].opts.sessionId, SESSION);
    } finally {
      await second.srv.close();
    }
  });

  test('the service closes during restarting and comes back on another port', async () => {
    const restarts = [];
    const dir = mkdtempSync(join(tmpdir(), 'ota-test-'));
    const sim = fastSim({ portSwitch: true, restartDelayMs: 300 });
    const srv = await startScanProLocalServer({
      service: { getStatus: () => ({ installed: true, running: false, version: FROM }), start: () => ({}) },
      options: { ...RANGE, stateDir: dir },
      ota: { sim, stateDir: dir, emitTelemetry: () => {} },
      onRestart: (e) => restarts.push(e),
    });
    try {
      const firstPort = srv.port;
      await download(srv);
      await post(srv, { action: 'install', target: 'app', package: pkg() });
      await waitForPhase(srv, 'restarting');

      // Down: the old port refuses connections.
      await new Promise((r) => setTimeout(r, 120));
      await assert.rejects(rawRequest(firstPort, 'GET', '/status'));

      await srv.whenRestarted();
      assert.notEqual(srv.port, firstPort);
      assert.ok(srv.port >= RANGE.portRangeStart && srv.port <= RANGE.portRangeEnd);
      assert.deepEqual(restarts.map((e) => e.type), ['down', 'up']);
      const st = await status(srv);
      assert.equal(st.phase, 'completed');
      assert.equal((await call(srv, 'GET', '/status')).body.version, TO);
    } finally {
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// The download and the install run in the local server, not in the page: the Scan tab can be
// closed and reopened at any point and must find the step where it is (brief "Requirement",
// spec §5.4 "Page load"). Each check below uses a FRESH client — it knows no port and no prior
// state, probes the range like the Scan tab does, and reads /update/status once.
async function freshClientStatus() {
  for (let port = RANGE.portRangeStart; port <= RANGE.portRangeEnd; port++) {
    try {
      const st = await rawRequest(port, 'GET', '/status');
      if (st.status === 200 && JSON.parse(st.text).service === 'SprintRayScanService') {
        const up = await rawRequest(port, 'GET', '/update/status');
        return { port, ...JSON.parse(up.text) };
      }
    } catch {
      // nothing on this port (or the service is between runs) — try the next one
    }
  }
  return null;
}

const idle = (ms) => new Promise((r) => setTimeout(r, ms));

describe('the web page closes and reopens (no client polling)', () => {
  test('a download advances with nobody polling, and a new client reads it mid-way and at the end', async () => {
    // 256 KB at 128 KB/s ≈ 2 s.
    const { srv } = await startService({ sim: fastSim({ downloadBytesPerSec: 128 * 1024 }) });
    try {
      assert.equal((await post(srv, { action: 'download', target: 'app', package: pkg() })).status, 200);
      // The page that started it is gone: not a single request for a while.
      await idle(700);
      const mid = await freshClientStatus();
      assert.equal(mid.phase, 'downloading');
      assert.equal(mid.action, 'download');
      assert.equal(mid.toVersion, TO);
      assert.ok(mid.percent > 0 && mid.percent < 100, `percent ${mid.percent}`);

      await idle(500);
      const later = await freshClientStatus();
      assert.ok(later.percent > mid.percent || later.phase !== 'downloading', 'progress moved without polling');

      await idle(2000);
      const end = await freshClientStatus();
      assert.equal(end.phase, 'downloaded');
      assert.equal(end.percent, 100);
      assert.equal(end.startedAt, mid.startedAt, 'the same step, not a new one');
    } finally {
      await srv.close();
    }
  });

  test('a new client finds the install mid-way, and finds it completed on the new port after the restart', async () => {
    const sim = fastSim({ installMs: 600, restartingHoldMs: 200, restartDelayMs: 300, portSwitch: true });
    const { srv } = await startService({ sim });
    try {
      await download(srv);
      const firstPort = srv.port;
      assert.equal((await post(srv, { action: 'install', target: 'app', package: pkg() })).status, 200);

      await idle(250);
      const mid = await freshClientStatus();
      assert.ok(['verifying', 'installing'].includes(mid.phase), mid.phase);
      assert.equal(mid.action, 'install');
      assert.equal(mid.toVersion, TO);

      // No requests through installing, restarting and the service coming back elsewhere.
      await idle(1800);
      const end = await freshClientStatus();
      assert.ok(end, 'the service is found again by probing');
      assert.notEqual(end.port, firstPort);
      assert.equal(end.phase, 'completed');
      assert.equal(end.toVersion, TO);
      assert.equal(end.startedAt, mid.startedAt);
      const st = await rawRequest(end.port, 'GET', '/status');
      assert.equal(JSON.parse(st.text).version, TO);
    } finally {
      await srv.close();
    }
  });

  test('a download survives a restart of the simulator itself and carries on', async () => {
    // Simulated: 10 MB at 4 MB/s ≈ 2.5 s, so the restart lands mid-way.
    const sim = () => fastSim({ downloadMode: 'simulated', simulatedSizeBytes: 10 * 1024 * 1024, downloadBytesPerSec: 4 * 1024 * 1024 });
    const first = await startService({ sim: sim() });
    await post(first.srv, { action: 'download', target: 'app', package: pkg() });
    await idle(900);
    const before = await freshClientStatus();
    assert.equal(before.phase, 'downloading');
    await first.srv.close();

    const second = await startService({ stateDir: first.dir, sim: sim() });
    try {
      const after = await freshClientStatus();
      assert.equal(after.phase, 'downloading');
      assert.equal(after.toVersion, TO);
      assert.equal(after.startedAt, before.startedAt);
      assert.ok(after.percent >= before.percent, `resumed at ${after.percent}%, was ${before.percent}%`);

      await idle(2500);
      assert.equal((await freshClientStatus()).phase, 'downloaded');
      assert.equal(packageFiles(first.dir).length, 1);
    } finally {
      await second.srv.close();
    }
  });
});

describe('fault injection (simulator only)', () => {
  test('a forced E_INSTALL_FAILED keeps the package; the retry installs it', async () => {
    const { srv, dir, events } = await startService({ sim: fastSim({ failOnce: 'installing:E_INSTALL_FAILED' }) });
    try {
      await download(srv);
      await post(srv, { action: 'install', target: 'app', package: pkg() });
      const failed = await waitForPhase(srv, ['failed', 'completed']);
      assert.equal(failed.error.code, 'E_INSTALL_FAILED');
      assert.equal(packageFiles(dir).length, 1);
      assert.equal(events.at(-1).data.errorCode, 'E_INSTALL_FAILED');

      assert.equal((await post(srv, { action: 'install', target: 'app', package: pkg() })).status, 200);
      assert.equal((await waitForPhase(srv, ['completed', 'failed'])).phase, 'completed');
    } finally {
      await srv.close();
    }
  });

  test('a forced download failure keeps the percent it failed at', async () => {
    const { srv } = await startService({ sim: fastSim({ fail: 'downloading:E_DOWNLOAD_FAILED@50', downloadBytesPerSec: 1024 * 1024 }) });
    try {
      const st = await download(srv);
      assert.equal(st.phase, 'failed');
      assert.equal(st.error.code, 'E_DOWNLOAD_FAILED');
      // `percent` stays where the bar was when it failed: past 0, short of the 50 % trigger.
      assert.ok(st.percent > 0 && st.percent < 50, `percent ${st.percent}`);
    } finally {
      await srv.close();
    }
  });

  test('an invalid Authenticode signature is E_VERIFY_FAILED and deletes the package', async () => {
    const { srv, dir } = await startService({ sim: fastSim({ signatureInvalid: true }) });
    try {
      await download(srv);
      await post(srv, { action: 'install', target: 'app', package: pkg() });
      const st = await waitForPhase(srv, ['failed', 'completed']);
      assert.equal(st.error.code, 'E_VERIFY_FAILED');
      assert.equal(packageFiles(dir).length, 0);
    } finally {
      await srv.close();
    }
  });

  test('a version mismatch after the restart is E_INSTALL_FAILED', async () => {
    const { srv } = await startService({ sim: fastSim({ versionMismatch: true }) });
    try {
      await download(srv);
      await post(srv, { action: 'install', target: 'app', package: pkg() });
      await srv.whenRestarted();
      const st = await waitForPhase(srv, ['failed', 'completed']);
      assert.equal(st.error.code, 'E_INSTALL_FAILED');
      assert.match(st.error.message, /reporting version 1\.0\.44\.9/);
      assert.equal((await call(srv, 'GET', '/status')).body.version, FROM);
    } finally {
      await srv.close();
    }
  });

  test('a stall freezes progress and updatedAt until it is cleared', async () => {
    const { srv, events } = await startService({ sim: fastSim({ downloadBytesPerSec: 512 * 1024, stall: 'downloading' }) });
    try {
      await post(srv, { action: 'download', target: 'app', package: pkg() });
      await new Promise((r) => setTimeout(r, 400));
      const a = await status(srv);
      await new Promise((r) => setTimeout(r, 300));
      const b = await status(srv);
      assert.equal(a.phase, 'downloading');
      assert.equal(b.updatedAt, a.updatedAt);
      assert.equal(b.percent, a.percent);

      const cleared = await call(srv, 'POST', '/_sim', { stall: null });
      assert.equal(cleared.status, 200);
      assert.equal(cleared.body.sim.stall, null);
      assert.equal((await waitForPhase(srv, ['downloaded', 'failed'])).phase, 'downloaded');
      // An open-ended stall is a download that hangs, not a lost network: no pause is reported.
      assert.deepEqual(names(events), [E.downloadStarted, E.downloadCompleted]);
    } finally {
      await srv.close();
    }
  });

  test('an older local server without /update answers 404', async () => {
    const { srv } = await startService({ sim: fastSim({ noUpdateRoute: true }) });
    try {
      assert.equal((await post(srv, { action: 'download', target: 'app', package: pkg() })).status, 404);
      assert.equal((await call(srv, 'GET', '/update/status')).status, 404);
      assert.equal((await call(srv, 'GET', '/status')).status, 200);
    } finally {
      await srv.close();
    }
  });

  test('an inactive session answers 503 on every path, OPTIONS included, with no CORS headers', async () => {
    const { srv } = await startService({ sim: fastSim({ inactiveSession: true }) });
    try {
      for (const [method, path] of [['GET', '/status'], ['GET', '/update/status'], ['OPTIONS', '/update']]) {
        const res = await rawRequest(srv.port, method, path, undefined, { Origin: 'https://x.sprintray.com' });
        assert.equal(res.status, 503, `${method} ${path}`);
        assert.equal(res.headers['access-control-allow-origin'], undefined);
        assert.equal(JSON.parse(res.text).error.code, 'E_INACTIVE_SESSION');
      }
    } finally {
      await srv.close();
    }
  });

  test('the control route is off unless enabled, refuses unknown switches, and resets', async () => {
    const off = await startService({ control: false });
    try {
      assert.equal((await call(off.srv, 'GET', '/_sim')).status, 404);
    } finally {
      await off.srv.close();
    }

    const { srv, dir } = await startService();
    try {
      assert.equal((await call(srv, 'POST', '/_sim', { nope: true })).status, 400);
      assert.equal((await call(srv, 'POST', '/_sim', { fail: 'installing:E_SCANNER_BATTERY_LOW' })).status, 400, 'firmware codes are not simulated');
      assert.equal((await call(srv, 'POST', '/_sim', { scanPro: { running: true } })).body.sim.scanPro.running, true);
      assert.equal((await call(srv, 'GET', '/status')).body.running, true);

      await download(srv);
      const reset = await call(srv, 'POST', '/_sim/reset');
      assert.equal(reset.body.status.phase, 'idle');
      assert.equal(packageFiles(dir).length, 0);
    } finally {
      await srv.close();
    }
  });
});

// Contract v1.2: the web makes a sessionId per update and sends it with every POST /update. The
// service keeps it with the status and the package, returns it, and stamps it on the step events.
describe('sessionId (contract v1.2)', () => {
  const OTHER = '7d1c2f6e-0a3b-4c5d-8e9f-a1b2c3d4e5f6';

  test('sessionId is required: missing or not a uuid is E_INVALID_ARGUMENT', async () => {
    const { srv, events } = await startService();
    try {
      const base = { action: 'download', target: 'app', package: pkg() };
      const bad = [
        base,
        { ...base, sessionId: null },
        { ...base, sessionId: '' },
        { ...base, sessionId: 42 },
        { ...base, sessionId: 'abc' },
        { ...base, sessionId: SESSION.replaceAll('-', '') },
        { ...base, sessionId: `${SESSION}0` },
        { ...base, action: 'install' },
        { ...base, action: 'install', sessionId: 'not-a-uuid' },
      ];
      for (const body of bad) {
        const res = await postRaw(srv, body);
        assert.equal(res.status, 400, JSON.stringify(body));
        assert.equal(res.body.error.code, 'E_INVALID_ARGUMENT', JSON.stringify(body));
        assert.match(res.body.error.message, /sessionId/);
      }
      // Refused requests start nothing: the status is still the idle one, with a null sessionId.
      const st = await status(srv);
      assert.equal(st.phase, 'idle');
      assert.equal(st.sessionId, null);
      assert.deepEqual(events, []);

      // Any uuid is taken as it was sent.
      const upper = randomUUID().toUpperCase();
      const ok = await postRaw(srv, { ...base, sessionId: upper });
      assert.equal(ok.status, 200);
      assert.equal(ok.body.sessionId, upper);
      assert.equal((await status(srv)).sessionId, upper);
      await waitForPhase(srv, ['downloaded', 'failed']);
    } finally {
      await srv.close();
    }
  });

  test('sessionId is saved with the package: it survives a restart, and the same download answers with the saved one', async () => {
    const first = await startService();
    assert.equal((await download(first.srv)).sessionId, SESSION);
    await first.srv.close();

    const second = await startService({ stateDir: first.dir });
    try {
      assert.equal((await status(second.srv)).sessionId, SESSION, 'read from disk by the new service');

      // The package is already on disk: nothing is downloaded, so it is still the first download.
      const again = await post(second.srv, { action: 'download', target: 'app', package: pkg(), sessionId: OTHER });
      assert.equal(again.status, 200);
      assert.equal(again.body.phase, 'downloaded');
      assert.equal(again.body.sessionId, SESSION, 'the saved sessionId, not the request\'s');
      assert.equal((await status(second.srv)).sessionId, SESSION);
      assert.deepEqual(second.events, [], 'no download happened, so no event');

      // The install is its own request: its events carry the sessionId it was sent with.
      const inst = await post(second.srv, { action: 'install', target: 'app', package: pkg() });
      assert.equal(inst.body.sessionId, SESSION);
      const done = await waitForPhase(second.srv, ['completed', 'failed']);
      assert.equal(done.phase, 'completed');
      assert.equal(done.sessionId, SESSION);
      assert.deepEqual(names(second.events), [E.installStarted, E.installCompleted]);
      assert.ok(second.events.every((e) => e.opts.sessionId === SESSION));
    } finally {
      await second.srv.close();
    }
  });

  test('a retry of a failed download keeps the sessionId the web sends again; another package brings its own', async () => {
    const { srv, events } = await startService({ sim: fastSim({ failOnce: 'downloading:E_DOWNLOAD_FAILED@50', downloadBytesPerSec: 1024 * 1024 }) });
    try {
      const failed = await download(srv);
      assert.equal(failed.phase, 'failed');
      assert.equal(failed.sessionId, SESSION, 'a failed step keeps its sessionId in the status');

      assert.equal((await download(srv)).phase, 'downloaded');
      assert.deepEqual(names(events), [E.downloadStarted, E.downloadCompleted, E.downloadStarted, E.downloadCompleted]);
      assert.ok(events.every((e) => e.opts.sessionId === SESSION));

      // A different package replaces the downloaded one and is a new update.
      const next = pkg({ version: '1.0.46.0', url: `${pkgBase}/ScanOS_1.0.46.0.exe` });
      const res = await post(srv, { action: 'download', target: 'app', package: next, sessionId: OTHER });
      assert.equal(res.body.sessionId, OTHER);
      const done = await waitForPhase(srv, ['downloaded', 'failed']);
      assert.equal(done.sessionId, OTHER);
      assert.equal(events.at(-1).opts.sessionId, OTHER);
    } finally {
      await srv.close();
    }
  });
});

describe('step events (contract §4.6)', () => {
  test('a download failure is the _completed event with result failed and the errorCode', async () => {
    const { srv, events } = await startService({ sim: fastSim({ fail: 'downloading:E_DOWNLOAD_FAILED@50', downloadBytesPerSec: 1024 * 1024 }) });
    try {
      assert.equal((await download(srv)).phase, 'failed');
      assert.deepEqual(names(events), [E.downloadStarted, E.downloadCompleted]);
      assert.deepEqual(timed(events[1].data), { toVersion: TO, result: 'failed', errorCode: 'E_DOWNLOAD_FAILED' });
      assert.equal(events[1].opts.severity, 'error');
      assert.equal(events[1].opts.sessionId, SESSION);
    } finally {
      await srv.close();
    }
  });

  test('a download the package server refuses reports its HTTP status', async () => {
    const { srv, events } = await startService();
    try {
      const st = await download(srv, pkg({ url: `${pkgBase}/missing.exe` }));
      assert.equal(st.error.code, 'E_DOWNLOAD_FAILED');
      assert.deepEqual(names(events), [E.downloadStarted, E.downloadCompleted]);
      assert.deepEqual(timed(events[1].data), { toVersion: TO, result: 'failed', errorCode: 'E_DOWNLOAD_FAILED', httpStatus: 404 });
    } finally {
      await srv.close();
    }
  });

  test('an optional field with no value is left out: no fromVersion when the installed version cannot be read', async () => {
    const { srv, events } = await startService({ scanPro: { version: '' } });
    try {
      const dl = await post(srv, { action: 'download', target: 'app', package: pkg() });
      assert.equal(dl.body.fromVersion, null);
      await waitForPhase(srv, ['downloaded', 'failed']);
      assert.deepEqual(names(events), [E.downloadStarted, E.downloadCompleted]);
      assert.deepEqual(events[0].data, { toVersion: TO });
    } finally {
      await srv.close();
    }
  });

  test('an install failure is the _completed event with result failed; the retry reports its own install', async () => {
    const { srv, events } = await startService({ sim: fastSim({ failOnce: 'installing:E_INSTALL_FAILED' }) });
    try {
      await download(srv);
      await post(srv, { action: 'install', target: 'app', package: pkg() });
      assert.equal((await waitForPhase(srv, ['failed', 'completed'])).phase, 'failed');
      assert.deepEqual(names(events), [E.downloadStarted, E.downloadCompleted, E.installStarted, E.installCompleted]);
      assert.deepEqual(timed(events[3].data), { toVersion: TO, result: 'failed', errorCode: 'E_INSTALL_FAILED' });
      assert.equal(events[3].opts.severity, 'error');

      await post(srv, { action: 'install', target: 'app', package: pkg() });
      assert.equal((await waitForPhase(srv, ['completed', 'failed'])).phase, 'completed');
      assert.deepEqual(names(events).slice(4), [E.installStarted, E.installCompleted]);
      assert.equal(events[5].data.result, 'success');
      assert.ok(events.every((e) => e.opts.sessionId === SESSION && !('target' in e.data)));
    } finally {
      await srv.close();
    }
  });

  test('a timed stall while downloading is a lost network: paused when it starts, resumed when it lifts', async () => {
    const { srv, events, sim } = await startService({ sim: fastSim({ downloadBytesPerSec: 512 * 1024, stall: 'downloading:1' }) });
    try {
      await post(srv, { action: 'download', target: 'app', package: pkg() });
      await new Promise((r) => setTimeout(r, 500));
      // The stall has begun and has not lifted yet: paused is out, resumed is not.
      assert.deepEqual(names(events), [E.downloadStarted, E.downloadPaused]);
      assert.deepEqual(events[1].data, { toVersion: TO, reason: 'network_lost' });
      assert.equal(events[1].opts.severity, 'warning');
      assert.equal((await status(srv)).phase, 'downloading', '/update/status stays downloading during a pause');

      assert.equal((await waitForPhase(srv, ['downloaded', 'failed'])).phase, 'downloaded');
      assert.deepEqual(names(events), [E.downloadStarted, E.downloadPaused, E.downloadResumed, E.downloadCompleted]);
      assert.deepEqual(events[2].data, { toVersion: TO });
      assert.equal(events[3].data.result, 'success');
      assert.ok(events[3].data.durationMs >= 1000, 'the download duration includes the pause');
      assert.ok(events.every((e) => e.opts.sessionId === SESSION));
      assert.equal(sim.stall, null, 'a timed stall happens once');
    } finally {
      await srv.close();
    }
  });

  test('the v1.1 install events are gone', async () => {
    const { srv, events } = await startService();
    try {
      await download(srv);
      await post(srv, { action: 'install', target: 'app', package: pkg() });
      assert.equal((await waitForPhase(srv, ['completed', 'failed'])).phase, 'completed');
      const sent = events.map((e) => e.name);
      assert.equal(sent.includes('app.exited'), false);
      assert.equal(sent.includes('app.updated'), false);
      assert.ok(events.every((e) => !('trigger' in e.data) && e.data.reason !== 'update'));
    } finally {
      await srv.close();
    }
  });

  test('the batch carries the update\'s sessionId, and neither a userId nor a scanner', async (t) => {
    const batches = [];
    const sink = createServer((req, res) => {
      let text = '';
      req.on('data', (c) => (text += c));
      req.on('end', () => {
        batches.push(JSON.parse(text));
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise((r) => sink.listen(0, '127.0.0.1', r));
    try {
      const r = await reportServiceEvent({
        url: `http://127.0.0.1:${sink.address().port}/telemetry/SprintRay/events`,
        apiKey: 'test-key',
        appVersion: FROM,
        installPath: '/tmp',
        deviceId: 'd',
        eventName: E.downloadStarted,
        eventData: { toVersion: TO },
        sessionId: SESSION,
        occurredAt: '2026-11-26T15:04:12.300+08:00',
      });
      if (r.skipped) return t.skip(r.skipped); // os.platform has no value on this OS: nothing is sent
      assert.equal(r.ok, true);
      assert.equal(batches.length, 1);
      const [event] = batches[0].events;
      assert.equal(event.eventName, E.downloadStarted);
      assert.equal(event.sessionId, SESSION);
      assert.equal(event.occurredAt, '2026-11-26T15:04:12.300+08:00', 'the time the step reported, not the time of sending');
      assert.deepEqual(event.eventData, { toVersion: TO });
      assert.equal('userId' in event, false);
      assert.equal('sequence' in event, false);
      assert.equal('scanner' in batches[0], false);
    } finally {
      sink.close();
    }
  });
});

describe('the contract switch (simulator only)', () => {
  test('1.1 plays a pre-1.2 service: sessionId ignored, none returned, no app.update_* events', async () => {
    const { srv, events } = await startService({ sim: fastSim({ contract: '1.1' }) });
    try {
      assert.deepEqual(await status(srv), {
        action: null, target: null, phase: 'idle', percent: null, fromVersion: null,
        toVersion: null, startedAt: null, updatedAt: null, error: null,
      });

      // No sessionId at all is accepted, as a web page from before v1.2 would send it …
      const dl = await postRaw(srv, { action: 'download', target: 'app', package: pkg() });
      assert.deepEqual(dl.body, { action: 'download', target: 'app', phase: 'downloading', fromVersion: FROM, toVersion: TO });
      const done = await waitForPhase(srv, ['downloaded', 'failed']);
      assert.equal(done.phase, 'downloaded');
      assert.equal('sessionId' in done, false);

      // … and so is one it does not understand, which is what the Scan tab sends today.
      const inst = await post(srv, { action: 'install', target: 'app', package: pkg() });
      assert.deepEqual(inst.body, { action: 'install', target: 'app', phase: 'verifying', fromVersion: FROM, toVersion: TO });
      const completed = await waitForPhase(srv, ['completed', 'failed']);
      assert.equal(completed.phase, 'completed');
      assert.equal('sessionId' in completed, false);
      assert.equal((await call(srv, 'GET', '/status')).body.version, TO);

      assert.deepEqual(events, []);
    } finally {
      await srv.close();
    }
  });

  test('1.1 does not validate sessionId', async () => {
    const { srv } = await startService({ sim: fastSim({ contract: '1.1' }) });
    try {
      const res = await postRaw(srv, { action: 'download', target: 'app', package: pkg(), sessionId: 'abc' });
      assert.equal(res.status, 200);
      assert.equal('sessionId' in res.body, false);
      await waitForPhase(srv, ['downloaded', 'failed']);
    } finally {
      await srv.close();
    }
  });

  test('the switch is 1.2 by default, set from the env, changed through /_sim, and validated', async () => {
    assert.equal(defaultSim().contract, '1.2');
    assert.deepEqual(loadOtaSimEnv({ SCANPRO_OTA_CONTRACT: '1.1' }), { contract: '1.1' });
    assert.deepEqual(loadOtaSimEnv({}), {});
    assert.throws(() => applySimPatch(defaultSim(), { contract: '2.0' }), /contract must be one of/);

    const { srv } = await startService();
    try {
      assert.equal((await call(srv, 'GET', '/_sim')).body.sim.contract, '1.2');
      assert.equal((await call(srv, 'POST', '/_sim', { contract: '1.0' })).status, 400);
      const older = (await call(srv, 'POST', '/_sim', { contract: '1.1' })).body;
      assert.equal(older.sim.contract, '1.1');
      assert.equal('sessionId' in older.status, false, 'the snapshot shows the status a caller would get');
      assert.equal((await postRaw(srv, { action: 'download', target: 'app', package: pkg() })).status, 200);
      await waitForPhase(srv, ['downloaded', 'failed']);

      // Back to 1.2: the field is required again.
      const current = (await call(srv, 'POST', '/_sim', { contract: '1.2' })).body;
      assert.equal(current.sim.contract, '1.2');
      assert.equal(current.status.sessionId, null);
      const res = await postRaw(srv, { action: 'install', target: 'app', package: pkg() });
      assert.equal(res.body.error.code, 'E_INVALID_ARGUMENT');
    } finally {
      await srv.close();
    }
  });

  test('a step started under 1.2 still sends its _completed when the switch goes to 1.1 while it runs', async () => {
    const { srv, events } = await startService({ sim: fastSim({ downloadBytesPerSec: 256 * 1024 }) });
    try {
      await post(srv, { action: 'download', target: 'app', package: pkg() });
      assert.equal((await call(srv, 'POST', '/_sim', { contract: '1.1' })).body.sim.contract, '1.1');
      assert.equal((await status(srv)).phase, 'downloading', 'the switch changed while the download was running');

      assert.equal((await waitForPhase(srv, ['downloaded', 'failed'])).phase, 'downloaded');
      assert.deepEqual(names(events), [E.downloadStarted, E.downloadCompleted]);
      assert.equal(events[1].data.result, 'success');
      assert.ok(events.every((e) => e.opts.sessionId === SESSION));
      assert.ok(Date.parse(events[0].opts.occurredAt) <= Date.parse(events[1].opts.occurredAt));
    } finally {
      await srv.close();
    }
  });

  test('a step accepted under 1.1 sends nothing, also when the switch goes back to 1.2 while it runs', async () => {
    const { srv, events } = await startService({ sim: fastSim({ contract: '1.1', downloadBytesPerSec: 256 * 1024 }) });
    try {
      await post(srv, { action: 'download', target: 'app', package: pkg() });
      assert.equal((await call(srv, 'POST', '/_sim', { contract: '1.2' })).body.sim.contract, '1.2');
      assert.equal((await status(srv)).phase, 'downloading', 'the switch changed while the download was running');

      const done = await waitForPhase(srv, ['downloaded', 'failed']);
      assert.equal(done.phase, 'downloaded');
      assert.equal(done.sessionId, null, 'the step was saved without a sessionId');
      assert.deepEqual(events, []);
    } finally {
      await srv.close();
    }
  });
});

test('service telemetry skips quietly without an endpoint or key', async () => {
  const r = await reportServiceEvent({
    url: '',
    apiKey: '',
    appVersion: TO,
    installPath: '/tmp',
    deviceId: 'd',
    eventName: E.installCompleted,
    eventData: { result: 'success' },
    sessionId: SESSION,
  });
  assert.equal(r.ok, false);
  assert.match(r.skipped ?? '', /endpoint|os\.platform/);
});
