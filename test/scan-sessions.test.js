// The rescan lookup of ScanPro_Rescan_API.md §4.1 over real HTTP: GET /scan-sessions/{id} answers
// from what /start recorded, purges at launch like ScanPro, and every simulator switch reaches the
// branch of the web's fallback table it is meant for.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { applySimPatch, defaultSim, encodeArgument, startScanProLocalServer } from '../src/local-server/index.js';

// A range of its own, clear of the app (29083–29183) and of ota.test.js (39291–39340).
const RANGE = { portRangeStart: 39391, portRangeEnd: 39440 };
const DAY_MS = 24 * 60 * 60 * 1000;

async function startService({ stateDir, sim = defaultSim(), started = true } = {}) {
  const dir = stateDir ?? mkdtempSync(join(tmpdir(), 'scan-sessions-test-'));
  const srv = await startScanProLocalServer({
    service: { getStatus: () => ({ installed: true, running: false, version: '1.0.45.0' }), start: () => ({ started }) },
    options: { ...RANGE, stateDir: dir },
    ota: { sim, stateDir: dir, control: true, emitTelemetry: () => {} },
  });
  assert.equal(srv.ok, true);
  return { srv, dir, sim };
}

function call(srv, method, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request(
      {
        host: '127.0.0.1',
        port: srv.port,
        method,
        path: `/scanpro/v1${path}`,
        agent: false,
        headers: { ...(payload !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}), ...headers },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, json: text ? JSON.parse(text) : null }));
      }
    );
    req.on('error', reject);
    req.end(payload);
  });
}

const launch = (srv, caseId, extra = {}) =>
  call(srv, 'POST', '/start', { argument: encodeArgument({ case: { ID: caseId }, ...extra }) });

const OFFSET_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/;

describe('GET /scan-sessions/{scanSessionId}', () => {
  test('a session never launched here: 200, exists = false, nulls', async () => {
    const { srv } = await startService();
    try {
      const id = randomUUID();
      const res = await call(srv, 'GET', `/scan-sessions/${id}`);
      assert.equal(res.status, 200);
      assert.deepEqual(res.json, { scanSessionId: id, exists: false, updatedAt: null, expiresAt: null });
    } finally {
      await srv.close();
    }
  });

  test('a launched case.ID is found, case-insensitively, with expiresAt = updatedAt + retention', async () => {
    const { srv } = await startService();
    try {
      const id = randomUUID();
      assert.equal((await launch(srv, id)).status, 200);

      const res = await call(srv, 'GET', `/scan-sessions/${id.toUpperCase()}`);
      assert.equal(res.status, 200);
      assert.equal(res.json.scanSessionId, id.toUpperCase(), 'echoes the path parameter as given');
      assert.equal(res.json.exists, true);
      assert.match(res.json.updatedAt, OFFSET_ISO);
      assert.match(res.json.expiresAt, OFFSET_ISO);
      assert.equal(Date.parse(res.json.expiresAt) - Date.parse(res.json.updatedAt), 7 * DAY_MS);

      const two = await call(srv, 'GET', `/scan-sessions/${id}?rawDataRetentionDays=2`);
      assert.equal(Date.parse(two.json.expiresAt) - Date.parse(two.json.updatedAt), 2 * DAY_MS);
    } finally {
      await srv.close();
    }
  });

  test('a failed /start records nothing', async () => {
    const { srv } = await startService({ started: false });
    try {
      const id = randomUUID();
      await launch(srv, id);
      assert.equal((await call(srv, 'GET', `/scan-sessions/${id}`)).json.exists, false);
    } finally {
      await srv.close();
    }
  });

  test('data past rawDataRetentionDays is not offered, even before it is purged', async () => {
    const { srv } = await startService();
    try {
      const id = randomUUID();
      await call(srv, 'POST', '/_sim/scan-sessions', { scanSessionId: id, updatedAt: new Date(Date.now() - 3 * DAY_MS).toISOString() });
      assert.equal((await call(srv, 'GET', `/scan-sessions/${id}`)).json.exists, true, 'within the 7-day default');
      assert.equal((await call(srv, 'GET', `/scan-sessions/${id}?rawDataRetentionDays=2`)).json.exists, false);
    } finally {
      await srv.close();
    }
  });

  test('a launch purges data past its own retention, like ScanPro', async () => {
    const { srv } = await startService();
    try {
      const old = randomUUID();
      await call(srv, 'POST', '/_sim/scan-sessions', { scanSessionId: old, updatedAt: new Date(Date.now() - 10 * DAY_MS).toISOString() });
      assert.equal((await call(srv, 'GET', `/scan-sessions/${old}?rawDataRetentionDays=30`)).json.exists, true);

      await launch(srv, randomUUID()); // default retention 7 d → the 10-day-old session goes
      assert.equal((await call(srv, 'GET', `/scan-sessions/${old}?rawDataRetentionDays=30`)).json.exists, false);

      const kept = randomUUID();
      await call(srv, 'POST', '/_sim/scan-sessions', { scanSessionId: kept, updatedAt: new Date(Date.now() - 10 * DAY_MS).toISOString() });
      await launch(srv, randomUUID(), { rawDataRetentionDays: 30 });
      assert.equal((await call(srv, 'GET', `/scan-sessions/${kept}?rawDataRetentionDays=30`)).json.exists, true);
    } finally {
      await srv.close();
    }
  });

  test('the record survives a restart of the service', async () => {
    const first = await startService();
    const id = randomUUID();
    await launch(first.srv, id);
    await first.srv.close();

    const second = await startService({ stateDir: first.dir });
    try {
      assert.equal((await call(second.srv, 'GET', `/scan-sessions/${id}`)).json.exists, true);
    } finally {
      await second.srv.close();
    }
  });

  test('deleted in ScanPro (control route) → exists = false', async () => {
    const { srv } = await startService();
    try {
      const id = randomUUID();
      await launch(srv, id);
      const del = await call(srv, 'DELETE', `/_sim/scan-sessions/${id}`);
      assert.equal(del.json.removed, 1);
      assert.equal((await call(srv, 'GET', `/scan-sessions/${id}`)).json.exists, false);
    } finally {
      await srv.close();
    }
  });

  test('400 E_INVALID_ARGUMENT for a non-GUID id or a bad rawDataRetentionDays', async () => {
    const { srv } = await startService();
    try {
      for (const path of ['/scan-sessions/not-a-guid', `/scan-sessions/${randomUUID()}?rawDataRetentionDays=0`, `/scan-sessions/${randomUUID()}?rawDataRetentionDays=1.5`, `/scan-sessions/${randomUUID()}?rawDataRetentionDays=`]) {
        const res = await call(srv, 'GET', path);
        assert.equal(res.status, 400, path);
        assert.equal(res.json.error.code, 'E_INVALID_ARGUMENT', path);
      }
    } finally {
      await srv.close();
    }
  });

  test('POST is a 405; the route sends CORS headers for an allowed origin', async () => {
    const { srv } = await startService();
    try {
      const id = randomUUID();
      assert.equal((await call(srv, 'POST', `/scan-sessions/${id}`, {})).status, 405);
      const res = await call(srv, 'GET', `/scan-sessions/${id}`, undefined, { Origin: 'https://dev.designservice.sprintray.com' });
      assert.equal(res.headers['access-control-allow-origin'], 'https://dev.designservice.sprintray.com');
    } finally {
      await srv.close();
    }
  });
});

describe('simulator switches', () => {
  test('noScanSessionRoute: an older local server answers 404', async () => {
    const { srv } = await startService({ sim: applySimPatch(defaultSim(), { noScanSessionRoute: true }) });
    try {
      const res = await call(srv, 'GET', `/scan-sessions/${randomUUID()}`);
      assert.equal(res.status, 404);
      assert.equal(res.json.error.code, 'NOT_FOUND');
    } finally {
      await srv.close();
    }
  });

  test('inactiveSession: 503 E_INACTIVE_SESSION', async () => {
    const { srv } = await startService({ sim: applySimPatch(defaultSim(), { inactiveSession: true }) });
    try {
      const res = await call(srv, 'GET', `/scan-sessions/${randomUUID()}`);
      assert.equal(res.status, 503);
      assert.equal(res.json.error.code, 'E_INACTIVE_SESSION');
    } finally {
      await srv.close();
    }
  });

  test('scanSessionAnswer forces exists / missing', async () => {
    const { srv, sim } = await startService();
    try {
      const unknown = randomUUID();
      applySimPatch(sim, { scanSessionAnswer: 'exists' });
      const yes = await call(srv, 'GET', `/scan-sessions/${unknown}?rawDataRetentionDays=3`);
      assert.equal(yes.json.exists, true);
      assert.equal(Date.parse(yes.json.expiresAt) - Date.parse(yes.json.updatedAt), 3 * DAY_MS);

      const launched = randomUUID();
      await launch(srv, launched);
      applySimPatch(sim, { scanSessionAnswer: 'missing' });
      assert.equal((await call(srv, 'GET', `/scan-sessions/${launched}`)).json.exists, false);

      assert.throws(() => applySimPatch(sim, { scanSessionAnswer: 'maybe' }), /scanSessionAnswer/);
    } finally {
      await srv.close();
    }
  });

  test('scanSessionDelayMs holds the answer', async () => {
    const { srv } = await startService({ sim: applySimPatch(defaultSim(), { scanSessionDelayMs: 300 }) });
    try {
      const t0 = Date.now();
      const res = await call(srv, 'GET', `/scan-sessions/${randomUUID()}`);
      assert.equal(res.status, 200);
      assert.ok(Date.now() - t0 >= 290, `answered after ${Date.now() - t0} ms`);
    } finally {
      await srv.close();
    }
  });

  test('the switches go through /_sim like the OTA ones', async () => {
    const { srv } = await startService();
    try {
      const res = await call(srv, 'POST', '/_sim', { scanSessionAnswer: 'exists', scanSessionDelayMs: 0 });
      assert.equal(res.status, 200);
      assert.equal(res.json.sim.scanSessionAnswer, 'exists');
      assert.equal((await call(srv, 'GET', `/scan-sessions/${randomUUID()}`)).json.exists, true);
    } finally {
      await srv.close();
    }
  });
});
