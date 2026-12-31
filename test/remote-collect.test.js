// What goes into a log bundle, and what is cut when it is too big. The limits are scaled down; the
// order in which things go is the contract's.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { collectLogs, LIMITS, parseCollectParams } from '../src/remote-support/collect.js';
import { describeCollection, describeTimeZone } from '../src/remote-support/logs-collect.js';
import { buildZip, crc32, zipEntry, zipSize } from '../src/remote-support/zip.js';
import { loadIdentity } from '../src/identity.js';
import { readZip } from './helpers/fake-remote-server.js';

const KB = 1024;
const SMALL = { ...LIMITS, zipBytes: 100 * KB, noteBytes: KB, tailBytes: 20 * KB, dumpBytes: 30 * KB };

function folder(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'collect-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, { size = 100, age = 0, content } = {}] of Object.entries(files)) {
    writeFileSync(join(dir, name), content ?? randomBytes(size));
    const at = new Date(Date.now() - age * 86_400_000);
    utimesSync(join(dir, name), at, at);
  }
  return dir;
}
// The zip, and what the note was told would not be in it.
async function collect(dir, over = {}) {
  let noted;
  const note = (collection) => {
    assert.equal(noted, undefined, 'one note');
    noted = structuredClone(collection);
  };
  const made = await collectLogs({ dir, params: { includeDumps: false, maxAgeDays: 7 }, scanner: 'connected', note, limits: SMALL, ...over });
  return { ...made, ...noted };
}
const names = (r) => [...readZip(r.zip).keys()].sort();
const cut = (r) => r.skipped.filter((m) => m.reason === 'SIZE_LIMIT').map((m) => m.path);

describe('the choice of files', () => {
  test('a whitelist: what no rule names stays out', async (t) => {
    const dir = folder(t, {
      'ScanPro.log': {}, 'ScanPro.1.log': { age: 6 }, 'ScanPro.2.log': { age: 8 }, 'postproc.log': { age: 100 }, 'postproc.1.log': {},
      'SprintRayScanService.log': {}, 'FCPS-1.bin': { age: 100 }, 'fw_msgs': {}, 'fw_msgs.0': {}, 'a.dmp': {},
      'System.evtx': {}, 'upper.stl': {}, 'journal.json': {}, '.env': {}, 'ScanPro.log.bak': {},
    });
    mkdirSync(join(dir, 'Scan3D.log')); // a folder is not a log
    const r = await collect(dir);
    assert.deepEqual(names(r), ['FCPS-1.bin', 'ScanPro.1.log', 'ScanPro.log', 'SprintRayScanService.log', 'fw_msgs', 'postproc.log']);
    assert.deepEqual(r.skipped.map((m) => `${m.path} ${m.reason}`), [
      'Scan3D.log NOT_FOUND', 'ai_log.txt NOT_FOUND', 'webcc.log NOT_FOUND', 'install.log NOT_FOUND',
    ]);
    assert.equal(r.fileCount, 6);
  });

  test('dumps: only when asked for, the three latest, none that is too big', async (t) => {
    const dir = folder(t, {
      'ScanPro.log': {}, 'one.dmp': { age: 1 }, 'two.dmp': { age: 2, size: 31 * KB }, 'three.dmp': { age: 3 }, 'four.dmp': { age: 4 }, 'old.dmp': { age: 9 },
    });
    const r = await collect(dir, { params: { includeDumps: true, maxAgeDays: 7 } });
    assert.deepEqual(names(r).filter((n) => n.endsWith('.dmp')), ['one.dmp', 'three.dmp']);
    assert.deepEqual(cut(r), ['two.dmp']);
  });

  test('a file that cannot be read is skipped; when none can be read the command fails', { skip: (process.platform === 'win32' || process.getuid?.() === 0) && 'needs file permissions' }, async (t) => {
    const dir = folder(t, { 'ScanPro.log': {}, 'Scan3D.log': {} });
    chmodSync(join(dir, 'Scan3D.log'), 0);
    const r = await collect(dir);
    assert.deepEqual(r.skipped.find((m) => m.path === 'Scan3D.log'), { path: 'Scan3D.log', reason: 'ACCESS_DENIED' });
    chmodSync(join(dir, 'ScanPro.log'), 0);
    await assert.rejects(collect(dir), { errorCode: 'E_LOG_READ_FAILED', retryable: true });
  });

  test('no folder, or nothing in it that is a log', async (t) => {
    await assert.rejects(collect(join(tmpdir(), 'not-there-at-all')), { errorCode: 'E_NO_LOGS_FOUND', retryable: false });
    await assert.rejects(collect(folder(t, { 'calibrationPara.txt': {} })), { errorCode: 'E_NO_LOGS_FOUND' });
  });

  test('a crash dump alone is not a log', async (t) => {
    const dir = folder(t, { 'a.dmp': {} });
    await assert.rejects(collect(dir, { params: { includeDumps: true, maxAgeDays: 7 } }), { errorCode: 'E_NO_LOGS_FOUND' });
  });

  test('the parameters and their defaults', () => {
    assert.deepEqual(parseCollectParams(undefined), { includeDumps: false, maxAgeDays: 7 });
    assert.deepEqual(parseCollectParams({ includeDumps: true, maxAgeDays: 30, other: 1 }), { includeDumps: true, maxAgeDays: 30 });
    for (const bad of [{ maxAgeDays: 0 }, { maxAgeDays: 31 }, { maxAgeDays: '7' }, { includeDumps: 1 }]) {
      assert.throws(() => parseCollectParams(bad), { errorCode: 'E_INVALID_PARAMS' });
    }
  });
});

describe('the size limits', () => {
  test('rotated logs go first, the oldest of them first, and only as many as needed', async (t) => {
    const dir = folder(t, {
      'ScanPro.log': { size: 30 * KB }, 'ScanPro.1.log': { size: 30 * KB, age: 1 }, 'ScanPro.2.log': { size: 30 * KB, age: 3 }, 'Scan3D.1.log': { size: 30 * KB, age: 2 },
    });
    const r = await collect(dir);
    assert.deepEqual(cut(r), ['ScanPro.2.log']);
    assert.ok(r.zip.length <= SMALL.zipBytes);
    assert.deepEqual(r.shortened, []);
  });

  test('then dumps, then the firmware log, then the end of each log is kept', async (t) => {
    const dir = folder(t, {
      'ScanPro.log': { size: 70 * KB }, 'Scan3D.log': { size: 70 * KB }, 'ScanPro.1.log': { size: 10 * KB, age: 1 },
      'new.dmp': { size: 10 * KB }, 'old.dmp': { size: 10 * KB, age: 2 }, 'fw_msgs': { size: 10 * KB }, 'postproc.log': {},
    });
    const r = await collect(dir, { params: { includeDumps: true, maxAgeDays: 7 } });
    assert.deepEqual(cut(r), ['ScanPro.1.log', 'old.dmp', 'new.dmp', 'fw_msgs']);
    assert.deepEqual(r.shortened, ['ScanPro.log', 'Scan3D.log']);
    assert.ok(readZip(r.zip).get('ScanPro.log').equals(readFileSync(join(dir, 'ScanPro.log')).subarray(50 * KB)), 'the last part of it');
  });

  test('only the zip counts: a long log that compresses well stays whole', async (t) => {
    const content = Buffer.alloc(500 * KB, 'e');
    const r = await collect(folder(t, { 'ScanPro.log': { content } }));
    assert.deepEqual(r.shortened, []);
    assert.ok(readZip(r.zip).get('ScanPro.log').equals(content));
  });

  test('when nothing helps the command fails for good', async (t) => {
    const dir = folder(t, { 'ScanPro.log': { size: 50 * KB }, 'Scan3D.log': { size: 50 * KB } });
    await assert.rejects(collect(dir, { limits: { ...SMALL, zipBytes: 30 * KB } }), { errorCode: 'E_PACKAGE_TOO_LARGE', retryable: false });
  });
});

describe('the note', () => {
  const line = Buffer.from('what was left out\n');

  test('is written before the packing, so the service log in the zip has it', async (t) => {
    const dir = folder(t, { 'ScanPro.log': {}, 'SprintRayScanService.log': { content: 'before\n' } });
    const r = await collect(dir, { note: () => appendFileSync(join(dir, 'SprintRayScanService.log'), line) });
    assert.equal(readZip(r.zip).get('SprintRayScanService.log').toString(), 'before\nwhat was left out\n');
    assert.equal(r.fileCount, 2);
  });

  test('takes a service log it has just created along, and one that was too old', async (t) => {
    for (const files of [{ 'ScanPro.log': {} }, { 'ScanPro.log': {}, 'SprintRayScanService.log': { age: 30, content: '' } }]) {
      const dir = folder(t, files);
      const r = await collect(dir, { note: () => appendFileSync(join(dir, 'SprintRayScanService.log'), line) });
      assert.ok(readZip(r.zip).get('SprintRayScanService.log').equals(line));
    }
  });

  test('fits in when the rest had to be cut, and is at the end that is kept', async (t) => {
    const dir = folder(t, { 'ScanPro.log': { size: 60 * KB }, 'SprintRayScanService.log': { size: 60 * KB } });
    let noted;
    const r = await collect(dir, {
      note: (collection) => {
        noted = structuredClone(collection);
        appendFileSync(join(dir, 'SprintRayScanService.log'), line);
      },
    });
    assert.deepEqual(noted.shortened, ['ScanPro.log', 'SprintRayScanService.log']);
    const log = readZip(r.zip).get('SprintRayScanService.log');
    assert.equal(log.length, 20 * KB);
    assert.ok(log.subarray(-line.length).equals(line));
    assert.ok(r.zip.length <= SMALL.zipBytes);
  });

  test('has room even when the rest would only just have fitted', async (t) => {
    const dir = folder(t, { 'ScanPro.log': { size: 60 * KB }, 'ScanPro.1.log': { size: 39.4 * KB }, 'SprintRayScanService.log': {} });
    const r = await collect(dir, { note: () => appendFileSync(join(dir, 'SprintRayScanService.log'), randomBytes(800)) });
    assert.deepEqual(names(r), ['ScanPro.log', 'SprintRayScanService.log']);
  });

  test('gives the time zone, what was skipped and why, and what was shortened', () => {
    const skipped = [{ path: 'webcc.log', reason: 'NOT_FOUND' }, { path: 'ScanPro.2.log', reason: 'SIZE_LIMIT' }];
    assert.match(
      describeCollection({ skipped, shortened: ['ScanPro.log'] }),
      /^logs\.collect: time zone UTC[+-]\d\d:\d\d \([^)]+\); skipped: webcc\.log NOT_FOUND, ScanPro\.2\.log SIZE_LIMIT; only the end of: ScanPro\.log$/
    );
    assert.match(describeCollection({ skipped: [], shortened: [] }), /; skipped: none$/);
    for (const [offset, text] of [[-480, 'UTC+08:00'], [0, 'UTC+00:00'], [210, 'UTC-03:30'], [-345, 'UTC+05:45']]) {
      assert.ok(describeTimeZone({ getTimezoneOffset: () => offset }).startsWith(`${text} (`), text);
    }
  });
});

describe('the zip', () => {
  test('is one that other programs open', async (t) => {
    assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
    const entries = [await zipEntry('a.log', Buffer.from('hello '.repeat(1000))), await zipEntry('empty.log', Buffer.alloc(0))];
    const zip = buildZip(entries);
    assert.equal(zip.length, zipSize(entries));
    const dir = mkdtempSync(join(tmpdir(), 'zip-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, 'x.zip'), zip);
    let unzip = true;
    try {
      execFileSync('unzip', ['-v'], { stdio: 'ignore' });
    } catch {
      unzip = false; // Windows; the reader in the helpers has already agreed with the writer
    }
    if (unzip) assert.match(execFileSync('unzip', ['-t', join(dir, 'x.zip')], { encoding: 'utf8' }), /No errors detected/);
    assert.equal(readZip(zip).get('a.log').toString(), 'hello '.repeat(1000));
  });
});

describe('the device id', () => {
  test('a saved one of another shape is made again, and the install keeps its id', async (t) => {
    const dir = folder(t, { 'identity.json': { content: JSON.stringify({ installationId: 'mine', deviceId: 'NOT-HEX' }) } });
    const first = await loadIdentity(dir);
    assert.match(first.deviceId, /^[0-9a-f]{64}$/);
    assert.equal(first.installationId, 'mine');
    assert.deepEqual(await loadIdentity(dir), first, 'and is stable from then on');
  });
});
