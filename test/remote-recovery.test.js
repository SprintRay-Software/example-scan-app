// What survives a crash. These tests run the real `serve` command in its own process and let the
// simulator kill it (SIGKILL) at every step; then they start it again on the same state directory.
// Also here, because it needs a process of its own: that nothing changes without the switch.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { loadRemoteSupportConfig } from '../src/config.js';
import { loadIdentity } from '../src/identity.js';
import { startScanProLocalServer } from '../src/local-server/index.js';
import { applyRemoteSimPatch, defaultRemoteSim, STEPS } from '../src/remote-support/sim.js';
import { API_KEY, readZip, startFakeServer } from './helpers/fake-remote-server.js';
import { until } from './helpers/remote-client.js';

const CLI = resolve(import.meta.dirname ?? new URL('.', import.meta.url).pathname, '..', 'src', 'index.js');

/**
 * A port nobody listens on. Tried, not fixed: two test runs may share a computer. And below the range
 * systems take the ports of outgoing connections from: a service that is killed here wants it back.
 */
async function freePort() {
  for (;;) {
    const port = 20_000 + Math.floor(Math.random() * 9_000);
    const probe = createServer().listen(port, '127.0.0.1');
    const [event] = await Promise.race(['listening', 'error'].map((name) => once(probe, name).then(() => [name], () => ['error'])));
    if (event !== 'listening') continue;
    probe.close();
    await once(probe, 'close');
    return port;
  }
}

async function world(t) {
  const server = await startFakeServer({ mqttEnabled: false });
  const root = mkdtempSync(join(tmpdir(), 'remote-kill-'));
  const children = [];
  const port = await freePort();

  function serve(...args) {
    const extra = typeof args[0] === 'object' ? args.shift() : {};
    const child = spawn(
      process.execPath,
      [CLI, 'serve', '--port-start', String(port), '--port-end', String(port), '--state-dir', root, '--sim-control', ...args],
      // A scheme nobody registers, so that looking for the handler has nothing to find.
      // Its own process group, so that what it starts can be stopped with it.
      { detached: true, env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, SCANPRO_URL_SCHEME: 'remotetest', SCANPRO_BASE_URL: server.url, SCANPRO_API_KEY: API_KEY, ...extra } }
    );
    child.output = '';
    child.stdout.on('data', (d) => (child.output += d));
    child.stderr.on('data', (d) => (child.output += d));
    child.ended = new Promise((r) => child.on('exit', (code, signal) => r({ code, signal })));
    children.push(child);
    return child;
  }
  t.after(async () => {
    for (const c of children) {
      try {
        process.kill(-c.pid, 'SIGKILL');
      } catch {
        // The whole group is gone already.
      }
    }
    await Promise.all(children.map((c) => c.ended));
    await server.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const local = async (path) => (await fetch(`http://127.0.0.1:${port}/scanpro/v1${path}`)).json();
  return {
    server, serve, local, root,
    journal: join(root, 'remote-support', 'journal.json'),
    leftovers: () => readdirSync(root).filter((n) => n.startsWith('scanpro-remote-')),
  };
}

// What the server hears after the restart, by the step the process died at.
const EXPECTED = {
  claimed: { reports: ['E_INTERRUPTED', 'succeeded'], starts: 1, puts: 1 },
  running: { reports: ['E_INTERRUPTED', 'succeeded'], starts: 2, puts: 1 },
  collecting: { reports: ['E_INTERRUPTED', 'succeeded'], starts: 2, puts: 1 },
  uploading: { reports: ['E_INTERRUPTED', 'succeeded'], starts: 2, puts: 2 },
  uploaded: { reports: ['succeeded'], starts: 1, puts: 1 },
  reporting: { reports: ['succeeded'], starts: 1, puts: 1 },
  reported: { reports: ['succeeded'], starts: 1, puts: 1 },
};

describe('killed and started again', { concurrency: 4 }, () => {
  for (const step of STEPS) {
    test(`after "${step}"`, async (t) => {
      const { server, serve, journal, leftovers } = await world(t);
      const command = server.issue();
      const first = serve('--remote-commands', '--remote-crash-at', step);
      assert.equal((await first.ended).signal, 'SIGKILL', first.output);
      assert.ok(existsSync(journal), 'the journal is what is left');

      const second = serve('--remote-commands');
      await until(() => command.status === 'succeeded' && !existsSync(journal), 'the end', 20_000).catch((err) => {
        throw new Error(`${err.message}\n${second.output}`);
      });
      assert.deepEqual(command.reports.map((r) => r.errorCode ?? r.status), EXPECTED[step].reports);
      assert.equal(command.starts, EXPECTED[step].starts);
      assert.equal(server.count('put'), EXPECTED[step].puts);
      assert.equal(server.bundles.size, EXPECTED[step].puts, 'every upload is a bundle of its own');
      assert.equal(server.bundleOf(command).object.length > 0, true, 'and one of them is the result');
      assert.deepEqual(leftovers(), []);
    });
  }

  test('SIGTERM hands the command back within the grace period', async (t) => {
    const { server, serve, journal } = await world(t);
    const command = server.issue();
    const child = serve('--remote-commands', '--remote-slow-collect', '600');
    await until(() => command.status === 'running', 'the start', 20_000);
    child.kill('SIGTERM');
    assert.equal((await child.ended).code, 0, child.output);
    assert.equal(command.reports[0].errorCode, 'E_INTERRUPTED');
    assert.ok(!existsSync(journal));
  });

  test('one device id in /status, telemetry and the API path, and none of this in the log', async (t) => {
    const { server, serve, local, root } = await world(t);
    const child = serve('--remote-commands');
    await until(() => server.count('claim') > 0, 'the startup claim', 20_000);
    const { deviceId, version } = await local('/status');
    assert.match(deviceId, /^[0-9a-f]{64}$/);
    assert.equal(server.of('claim')[0].deviceId, deviceId);
    assert.deepEqual(server.of('claim')[0].body, { appVersion: version }, 'and the version is the same one, too');
    assert.equal((await loadIdentity(root)).deviceId, deviceId, 'what telemetry loads');
    assert.equal((await local('/_sim/remote-support')).deviceId, deviceId);
    assert.ok(!child.output.includes(API_KEY));
  });

  test('a mistyped switch or a missing key is said before anything starts', async (t) => {
    const { serve } = await world(t);
    const mistyped = serve('--remote-commands', '--remote-crash-at', 'nowhere');
    const keyless = serve({ SCANPRO_API_KEY: '' }, '--remote-commands');
    assert.notEqual((await mistyped.ended).code, 0);
    assert.match(mistyped.output, /crashAt must be one of/);
    assert.notEqual((await keyless.ended).code, 0);
    assert.match(keyless.output, /need SCANPRO_BASE_URL and SCANPRO_API_KEY/);
  });
});

describe('without the switch', { concurrency: 4 }, () => {
  test('the service makes no call, writes no file and says nothing new in /status', async (t) => {
    const { server, serve, local, root } = await world(t);
    serve();
    const status = await until(() => local('/status').catch(() => null), 'the service', 20_000);
    assert.deepEqual(Object.keys(status), ['service', 'running', 'installed', 'version']);
    assert.equal((await local('/_sim/remote-support')).error.code, 'NOT_FOUND');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(server.calls.length, 0);
    assert.ok(!existsSync(join(root, 'remote-support')));
  });

  test('nothing imports the MQTT library before it is needed', () => {
    const src = resolve(CLI, '..');
    const importers = readdirSync(src, { recursive: true })
      .filter((f) => f.endsWith('.js'))
      .filter((f) => /^import .* from 'mqtt'|await import\('mqtt'\)/m.test(readFileSync(join(src, f), 'utf8')));
    assert.deepEqual(importers.map((f) => f.replaceAll('\\', '/')), ['remote-support/index.js']);
    const host = readFileSync(join(src, 'local-server', 'index.js'), 'utf8');
    assert.ok(!/^import .*remote-support/m.test(host), 'the client is only imported when it starts');
  });

  test('the settings', () => {
    assert.deepEqual({ ...loadRemoteSupportConfig({}), timings: null }, { enabled: false, baseUrl: '', apiKey: '', brand: 'allied-star', timings: null });
    const on = loadRemoteSupportConfig({
      SCANPRO_REMOTE_COMMANDS: '1', SCANPRO_BASE_URL: 'https://gateway.example/api/', SCANPRO_API_KEY: ' key ',
      SCANPRO_REMOTE_BRAND: 'other', SCANPRO_REMOTE_TIMINGS: 'renewAfter=60',
    });
    assert.deepEqual([on.enabled, on.baseUrl, on.apiKey, on.brand, on.timings.renewAfter], [true, 'https://gateway.example', 'key', 'other', 60]);
    assert.equal(loadRemoteSupportConfig({ SCANPRO_REMOTE_TIMINGS: 'nope=1' }).enabled, false, 'read only when it is on');
    assert.throws(() => loadRemoteSupportConfig({ SCANPRO_REMOTE_COMMANDS: '1', SCANPRO_REMOTE_TIMINGS: 'nope=1' }), /unknown timing/);
    assert.throws(() => applyRemoteSimPatch(defaultRemoteSim(), { crashAt: 'later' }), /must be one of/);
    assert.throws(() => applyRemoteSimPatch(defaultRemoteSim(), { nope: 1 }), /unknown simulator switch/);
  });
});

describe('with the service', () => {
  test('a client that cannot start does not take the service with it', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'remote-blocked-'));
    writeFileSync(join(root, 'remote-support'), 'a file where the folder should be');
    const lines = [];
    const service = await startScanProLocalServer({
      service: { getStatus: () => ({ installed: true, running: false, version: '1.0.44.9' }), start: () => ({ started: true }) },
      options: { portRangeStart: 39390, portRangeEnd: 39399, stateDir: root },
      log: (line) => lines.push(line),
      remoteSupport: { config: loadRemoteSupportConfig({ SCANPRO_BASE_URL: 'http://127.0.0.1:9', SCANPRO_API_KEY: API_KEY }) },
    });
    t.after(async () => {
      await service.close();
      rmSync(root, { recursive: true, force: true });
    });
    assert.equal(service.remoteSupport, null);
    assert.ok(lines.some((l) => l.includes('remote commands did not start')));
    assert.equal((await fetch(`${service.url}/scanpro/v1/status`)).status, 200);
  });

  test('an app update stops the command first and the new service finishes it', async (t) => {
    const server = await startFakeServer({ mqttEnabled: false });
    const root = mkdtempSync(join(tmpdir(), 'remote-ota-'));
    const sim = applyRemoteSimPatch(defaultRemoteSim(), { scanUploading: true }); // holds the command back
    const env = { SCANPRO_BASE_URL: server.url, SCANPRO_API_KEY: API_KEY, SCANPRO_REMOTE_TIMINGS: 'claimMinInterval=0.2' };
    const service = await startScanProLocalServer({
      service: { getStatus: () => ({ installed: true, running: false, version: '1.0.44.9' }), start: () => ({ started: true }) },
      options: { portRangeStart: 39390, portRangeEnd: 39399, stateDir: root },
      ota: { stateDir: root, emitTelemetry: () => {} },
      remoteSupport: { config: loadRemoteSupportConfig(env, true), sim, testing: { tempRoot: root } },
    });
    t.after(async () => {
      await service.close();
      await server.close();
      rmSync(root, { recursive: true, force: true });
    });
    Object.assign(service.ota.sim, { simulatedSizeBytes: 1024, installMs: 20, restartingHoldMs: 20, restartDelayMs: 100, verifyMs: 5 });

    const command = server.issue();
    await until(() => command.status === 'running', 'the start');
    const post = (action) =>
      fetch(`${service.url}/scanpro/v1/update`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Connection: 'close' },
        body: JSON.stringify({
          action, target: 'app', sessionId: '0b0e7a52-6c1f-4e0c-9a54-3f2d6f1f8a11',
          package: { version: '1.0.45.0', url: 'https://cdn.example/ScanOS.exe', md5: 'd41d8cd98f00b204e9800998ecf8427e' },
        }),
      }).then((r) => r.json());
    await post('download');
    await until(() => service.ota.controller.getStatus().phase === 'downloaded', 'the download');
    await post('install');
    await until(() => command.reports.length === 1, 'the command to be handed back');
    assert.equal(command.reports[0].errorCode, 'E_INTERRUPTED');
    await until(() => command.starts === 2, 'the new service to start it');
    const versions = () => server.of('claim').map((c) => c.body.appVersion);
    assert.equal(versions()[0], '1.0.44.9');
    assert.equal(versions().at(-1), '1.0.45.0');

    // The version can change without a restart, too: here the simulated update is forgotten.
    const claimed = server.count('claim');
    service.ota.reset();
    applyRemoteSimPatch(sim, { scanUploading: false });
    await until(() => command.status === 'succeeded' && server.count('claim') > claimed, 'the end and the next claim');
    assert.equal(versions().at(-1), '1.0.44.9', 'a claim says what /status says at that moment');
    assert.ok(readZip(server.bundleOf(command).object).has('SprintRayScanService.log'));
  });
});
