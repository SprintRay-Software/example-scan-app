// What goes into a log bundle, and what gives way when it is too big (§9.2, §9.3).
//
// The list is a whitelist: a file that no rule names is not collected, so event logs, scans,
// screenshots, token caches and the journal cannot get in by being in the wrong folder.

import { open, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { CommandFailure } from './errors.js';
import { buildZip, zipEntry, zipSize } from './zip.js';

const MIB = 1024 * 1024;
export const LIMITS = Object.freeze({
  zipBytes: 50 * MIB,
  noteBytes: 64 * 1024, // of those, kept free for what the service log gains while this runs
  tailBytes: 10 * MIB, // what is left of each log when nothing else can be dropped
  dumps: 3,
  dumpBytes: 20 * MIB,
});

// The part a file plays in the size rules. Order of sacrifice: rotated, dump, firmware, then tails.
const CURRENT_LOGS = ['ScanPro.log', 'Scan3D.log', 'postproc.log', 'ai_log.txt', 'webcc.log', 'install.log'];
const ROTATED = /^(ScanPro|Scan3D|SprintRayScanService)\.\d+\.log$/;
const SERVICE_LOG = 'SprintRayScanService.log';
const EXTRAS = /^(calibrationPara\.txt|FCPS-.*\.bin)$/;

/** Read the parameters of `logs.collect` (§9.1). */
export function parseCollectParams(params) {
  const { includeDumps = false, maxAgeDays = 7 } = params ?? {};
  if (typeof includeDumps !== 'boolean') throw new CommandFailure('E_INVALID_PARAMS', 'includeDumps must be true or false');
  if (!Number.isInteger(maxAgeDays) || maxAgeDays < 1 || maxAgeDays > 30) {
    throw new CommandFailure('E_INVALID_PARAMS', 'maxAgeDays must be a whole number from 1 to 30');
  }
  return { includeDumps, maxAgeDays };
}

function readErrorReason(err) {
  if (err.code === 'ENOENT') return 'NOT_FOUND';
  if (err.code === 'EACCES' || err.code === 'EPERM') return 'ACCESS_DENIED';
  if (err.code === 'EBUSY') return 'LOCKED';
  return 'READ_FAILED';
}

// The size is taken once: a log that is being written to while it is read ends where it ended when
// it was opened. (On Windows Node opens files with all three share flags, so a running ScanPro is not
// in the way.)
async function readLog(file) {
  const handle = await open(file, 'r');
  try {
    const { size, mtime } = await handle.stat();
    const bytes = Buffer.alloc(size);
    let done = 0;
    while (done < size) {
      const { bytesRead } = await handle.read(bytes, done, size - done, done);
      if (bytesRead === 0) break;
      done += bytesRead;
    }
    return { bytes: bytes.subarray(0, done), mtime };
  } finally {
    await handle.close();
  }
}

/**
 * Collect the logs of `dir` into one zip.
 *
 * `note` is told what will not be in it, and writes that into the service log. It is called once, when
 * the choice is final, and the service log is read after it: that line has to be in the zip.
 *
 * @param {object} opts
 * @param {string} opts.dir
 * @param {{ includeDumps: boolean, maxAgeDays: number }} opts.params
 * @param {'connected'|'busy'|'none'} opts.scanner
 * @param {(collection: { skipped: Array<{ path: string, reason: string }>, shortened: string[] }) => void|Promise<void>} [opts.note]
 * @param {() => void} [opts.checkpoint]  called between files; throws to stop
 * @param {typeof LIMITS} [opts.limits]
 * @returns {Promise<{ zip: Buffer, fileCount: number }>}
 */
export async function collectLogs({ dir, params, scanner, note = () => {}, checkpoint = () => {}, limits = LIMITS }) {
  const skipped = [];
  const shortened = [];
  const picked = [];
  let logsSeen = 0;

  const names = new Map(); // name -> { size, mtime }
  let listing = [];
  try {
    listing = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code !== 'ENOENT') throw new CommandFailure('E_LOG_READ_FAILED', `the log folder cannot be read (${err.code})`);
  }
  for (const item of listing) if (item.isFile()) names.set(item.name, null);

  const oldest = Date.now() - params.maxAgeDays * 24 * 60 * 60 * 1000;
  const isRecent = (file) => file.mtime.getTime() >= oldest;

  // Read one file and keep it if `accept` agrees. One that cannot be read is skipped, never the end.
  async function pick(path, role, { accept = () => true, isLog = true } = {}) {
    checkpoint();
    if (!names.has(path)) {
      skipped.push({ path, reason: 'NOT_FOUND' });
      return;
    }
    let file;
    try {
      file = await readLog(join(dir, path));
    } catch (err) {
      if (isLog) logsSeen += 1;
      skipped.push({ path, reason: readErrorReason(err) });
      return;
    }
    if (!accept(file)) return;
    if (isLog) logsSeen += 1;
    picked.push({ path, role, isLog, bytes: file.bytes, mtime: file.mtime });
  }

  for (const name of CURRENT_LOGS) await pick(name, 'log');
  if (names.has(SERVICE_LOG)) await pick(SERVICE_LOG, 'log', { accept: isRecent });
  for (const name of [...names.keys()].filter((n) => ROTATED.test(n)).sort()) await pick(name, 'rotated', { accept: isRecent });
  for (const name of [...names.keys()].filter((n) => EXTRAS.test(n)).sort()) await pick(name, 'extra', { isLog: false });

  // The firmware log is read over the scanner's connection, which a running scan needs for itself.
  if (scanner === 'connected') await pick('fw_msgs', 'firmware');
  else skipped.push({ path: 'fw_msgs', reason: scanner === 'busy' ? 'SCANNER_BUSY' : 'SCANNER_NOT_CONNECTED' });

  if (params.includeDumps) {
    const dumps = [];
    for (const name of [...names.keys()].filter((n) => n.endsWith('.dmp'))) {
      checkpoint();
      try {
        const handle = await open(join(dir, name), 'r');
        const { size, mtime } = await handle.stat().finally(() => handle.close());
        if (isRecent({ mtime })) dumps.push({ name, size, mtime });
      } catch (err) {
        skipped.push({ path: name, reason: readErrorReason(err) });
      }
    }
    dumps.sort((a, b) => b.mtime - a.mtime);
    for (const dump of dumps.slice(0, limits.dumps)) {
      if (dump.size > limits.dumpBytes) skipped.push({ path: dump.name, reason: 'SIZE_LIMIT' });
      else await pick(dump.name, 'dump', { isLog: false });
    }
  }

  if (!picked.some((f) => f.isLog)) {
    if (logsSeen > 0) throw new CommandFailure('E_LOG_READ_FAILED', `none of ${logsSeen} log files could be read`);
    throw new CommandFailure('E_NO_LOGS_FOUND', 'there is no log in the log folder');
  }

  let entries = [];
  for (const file of picked) {
    checkpoint();
    entries.push({ ...(await zipEntry(file.path, file.bytes, file.mtime)), file });
  }

  const fits = (limit = limits.zipBytes - limits.noteBytes) => zipSize(entries) <= limit;
  const tail = (bytes) => bytes.subarray(Math.max(0, bytes.length - limits.tailBytes));

  for (const role of ['rotated', 'dump', 'firmware']) {
    for (const entry of entries.filter((e) => e.file.role === role).sort((a, b) => a.file.mtime - b.file.mtime)) {
      if (fits()) break;
      entries = entries.filter((e) => e !== entry);
      skipped.push({ path: entry.path, reason: 'SIZE_LIMIT' });
    }
  }
  if (!fits()) {
    for (const [i, { path, file }] of entries.entries()) {
      checkpoint();
      if (file.role !== 'log' || file.bytes.length <= limits.tailBytes) continue;
      entries[i] = { ...(await zipEntry(path, tail(file.bytes), file.mtime)), file };
      shortened.push(path);
    }
  }
  const tooLarge = () => new CommandFailure('E_PACKAGE_TOO_LARGE', `still ${zipSize(entries)} bytes after everything was cut`);
  if (!fits()) throw tooLarge();

  await note({ skipped, shortened });
  const latest = await readLog(join(dir, SERVICE_LOG)).catch(() => null); // unreadable: it was skipped above
  if (latest && isRecent(latest)) {
    const bytes = shortened.includes(SERVICE_LOG) ? tail(latest.bytes) : latest.bytes;
    entries = [...entries.filter((e) => e.path !== SERVICE_LOG), await zipEntry(SERVICE_LOG, bytes, latest.mtime)];
  }
  if (!fits(limits.zipBytes)) throw tooLarge();

  return { zip: buildZip(entries), fileCount: entries.length };
}
