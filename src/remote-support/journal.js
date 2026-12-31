// The one file the contract asks for (§3.3, §8.2): what this computer is doing right now.
//
// It is written before anything else happens to a command and cleared only when the server has the
// result, so whatever kills the process in between, the next start knows what to finish. While it
// exists no new command may be claimed.
//
// A write is a temporary file, flushed to the disk, then renamed over the old one: after a power
// cut the file is the old one or the new one, never half of either.

import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

export const PHASES = Object.freeze(['claimed', 'running', 'uploaded', 'reporting']);

function isEntry(value) {
  return (
    Boolean(value) &&
    typeof value.commandId === 'string' &&
    typeof value.leaseId === 'string' &&
    PHASES.includes(value.phase) &&
    (value.phase !== 'uploaded' || typeof value.result === 'object') &&
    (value.phase !== 'reporting' || typeof value.finalRequest === 'object')
  );
}

/**
 * @param {string} file
 * @param {(msg: string) => void} log
 */
export function openJournal(file, log = () => {}) {
  mkdirSync(dirname(file), { recursive: true });
  let phase = null;

  return {
    file,

    /** The unfinished command, or null. A file that cannot be understood is deleted (§8.3). */
    read() {
      let text;
      try {
        text = readFileSync(file, 'utf8');
      } catch {
        return null;
      }
      try {
        const entry = JSON.parse(text);
        if (isEntry(entry)) {
          phase = entry.phase;
          return entry;
        }
      } catch {
        // handled below
      }
      log('journal: unreadable, deleted — the lease runs out by itself and the command comes back');
      rmSync(file, { force: true });
      return null;
    },

    write(entry) {
      const tmp = `${file}.tmp`;
      const fd = openSync(tmp, 'w', 0o600);
      try {
        writeSync(fd, JSON.stringify(entry, null, 2));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, file);
      if (entry.phase !== phase) log(`journal: ${phase ?? 'empty'} -> ${entry.phase} (command ${entry.commandId})`);
      phase = entry.phase;
    },

    clear() {
      rmSync(file, { force: true });
      if (phase) log(`journal: ${phase} -> empty`);
      phase = null;
    },
  };
}
