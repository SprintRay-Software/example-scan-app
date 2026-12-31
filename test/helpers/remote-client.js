// Starts the remote-command client against the fake server, on a clock where a second lasts 20 ms.
//
// A busy computer makes everything later, never earlier. So a test holds a wait to its lower bound
// closely, and to an upper one only as far as it takes to rule out the next possible value.

import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { applyRemoteSimPatch, defaultRemoteSim, startRemoteSupport } from '../../src/remote-support/index.js';
import { DEFAULT_TIMINGS } from '../../src/remote-support/time.js';
import { API_KEY, startFakeBroker, startFakeServer } from './fake-remote-server.js';

export const SECOND_MS = 20;
export const DEVICE_ID = '9f2b7c1a55d3e0a4b8c6d9e2f1043a7b6c5d4e3f2a1b0c9d8e7f6a5b4c3d2e1f';

export async function until(check, what = 'the condition', timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Why the claims were made, oldest first. Only the client's log says so; the request does not. */
export const reasons = (client) => client.lines.map((l) => l.match(/claim \((\w+), mqtt/)?.[1]).filter(Boolean);

/** Let this many contract seconds pass. */
export const pass = (seconds) => new Promise((r) => setTimeout(r, seconds * SECOND_MS));

/**
 * @param {import('node:test').TestContext} t  everything is stopped when the test ends
 * @param {object} [opts]  { mqtt, server, sim, timings, random }
 */
export async function setup(t, { mqtt = true, server: serverOptions = {}, sim: patch = {}, timings = {}, random } = {}) {
  const broker = await startFakeBroker({ secondMs: SECOND_MS });
  const server = await startFakeServer({ secondMs: SECOND_MS, mqttEnabled: mqtt, broker, ...serverOptions });
  const root = mkdtempSync(join(tmpdir(), 'remote-test-'));
  const stateDir = join(root, 'state');
  const clients = [];

  async function start({ sim: more = {}, stateDir: dir = stateDir } = {}) {
    const lines = [];
    const client = await startRemoteSupport({
      // The watcher looks for late timers, which a busy test machine has plenty of.
      // And 10 s for a request are 200 ms here, which the first request of a process can take.
      config: { baseUrl: server.url, apiKey: API_KEY, brand: 'allied-star', timings: { ...DEFAULT_TIMINGS, watchEvery: 1e5, httpTimeout: 50, ...timings } },
      deviceId: DEVICE_ID,
      stateDir: dir,
      appVersion: () => '1.0.46.0',
      scannerSerial: 'CFAA0002',
      sim: applyRemoteSimPatch(defaultRemoteSim(), { ...patch, ...more }),
      log: (line) => lines.push(line),
      testing: {
        secondMs: SECOND_MS,
        random,
        tempRoot: root,
        openSocket: ({ host, port }) => ({ socket: connect({ host, port }), readyEvent: 'connect' }),
      },
    });
    client.lines = lines;
    clients.push(client);
    return client;
  }

  t.after(async () => {
    await Promise.all(clients.map((c) => c.stop()));
    await server.close();
    await broker.close();
    rmSync(root, { recursive: true, force: true });
  });

  const journalFile = join(stateDir, 'remote-support', 'journal.json');
  return {
    server, broker, start, stateDir, root, journalFile,
    client: await start(),
    journal: () => (existsSync(journalFile) ? JSON.parse(readFileSync(journalFile, 'utf8')) : null),
    leftovers: () => readdirSync(root).filter((n) => n.startsWith('scanpro-remote-')),
  };
}
