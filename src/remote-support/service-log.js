// `SprintRayScanService.log`: what the remote-command client did, in the line format of ScanPro's
// own logs (time, thread, level, source, line, message). The contract asks for these lines (§13)
// because this file is itself collected and uploaded — which is also why no secret may reach it.
//
// The callers never pass one. `hide()` is the second lock on that door: a registered value, and the
// query of any URL, is replaced before a line is written anywhere.

import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

const MAX_BYTES = 5 * 1024 * 1024;

function localTime(date) {
  const pad = (n, width = 2) => String(n).padStart(width, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
  );
}

/**
 * @param {string} file
 * @param {(msg: string) => void} echo  where the host shows its log
 */
export function openServiceLog(file, echo = () => {}) {
  const secrets = new Set();
  mkdirSync(dirname(file), { recursive: true });
  try {
    if (statSync(file).size > MAX_BYTES) renameSync(file, file.replace(/\.log$/, '.1.log'));
  } catch {
    // no log yet
  }

  function log(message) {
    let line = String(message).replace(/(https?:\/\/[^\s?]+)\?\S*/g, '$1');
    for (const secret of secrets) line = line.split(secret).join('***');
    try {
      appendFileSync(file, `${localTime(new Date())}, ${process.pid}, I, remote-support, 0, ${line}\n`);
    } catch {
      // a full or read-only disk must not stop the service
    }
    echo(`[remote] ${line}`);
  }

  log.file = file;
  log.hide = (secret) => {
    if (secret) secrets.add(String(secret));
  };
  return log;
}
