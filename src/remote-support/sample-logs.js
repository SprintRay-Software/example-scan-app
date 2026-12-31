// The log folder of a ScanPro that is not installed: small generated files with the names of §9.2.
// They hold made-up lines and nothing from this computer, except for the client's own
// SprintRayScanService.log, which is copied in because it is the real thing here.
//
// Files that must never be collected are generated as well, so that a look into the uploaded zip
// proves they were left out rather than that there were none.

import { randomBytes } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { basename, join } from 'node:path';

const MIB = 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;

function sampleLines(source, count) {
  const start = Date.now() - count * 1000;
  let text = '';
  for (let i = 0; i < count; i++) {
    const at = new Date(start + i * 1000).toISOString().replace('T', ' ').replace('Z', '');
    text += `${at}, ${1000 + (i % 7)}, D, ${source}.cpp, ${100 + i}, example log line ${i}\n`;
  }
  return text;
}

/**
 * Write the folder.
 * @param {string} dir
 * @param {object} [opts]
 * @param {string} [opts.serviceLog]  the client's own log file
 * @param {number} [opts.sizeMb]      add this much that does not compress, to reach the size limits:
 *   half of it in ScanPro.log, a quarter in one rotated file of each kind
 */
export function writeSampleLogs(dir, { serviceLog, sizeMb = 0 } = {}) {
  mkdirSync(dir, { recursive: true });
  const write = (name, content, ageDays = 0) => {
    const file = join(dir, name);
    writeFileSync(file, content);
    if (ageDays > 0) {
      const at = new Date(Date.now() - ageDays * DAY_MS);
      utimesSync(file, at, at);
    }
    return file;
  };

  write('ScanPro.log', sampleLines('ScanPro', 400));
  write('ScanPro.1.log', sampleLines('ScanPro', 400), 1);
  write('ScanPro.2.log', sampleLines('ScanPro', 400), 5);
  write('ScanPro.3.log', sampleLines('ScanPro', 400), 20);
  write('Scan3D.log', sampleLines('Scan3D', 400));
  write('Scan3D.1.log', sampleLines('Scan3D', 400), 2);
  write('postproc.log', sampleLines('postproc', 50));
  write('ai_log.txt', sampleLines('ai', 50));
  write('install.log', sampleLines('install', 20), 40); // the current file goes in whatever its age
  // webcc.log is missing on purpose: an absent file is reported, not an error.
  write('calibrationPara.txt', 'example=1\n', 90);
  write('FCPS-EXAMPLE.bin', Buffer.from('example'), 90);
  write('fw_msgs', sampleLines('fw', 100));
  write('fw_msgs.0', sampleLines('fw', 100), 1);
  for (let i = 1; i <= 4; i++) write(`scan3d_api.${i}.dmp`, Buffer.alloc(4096, i), i);

  // Never to be collected.
  write('Application.evtx', 'must not be collected\n');
  write('upper.ply', 'must not be collected\n');
  write('screenshot.png', 'must not be collected\n');
  write('token-cache.json', '{"note":"must not be collected"}\n');

  if (sizeMb > 0) {
    const block = randomBytes(MIB); // longer than DEFLATE's window, so repeating it does not help
    const grow = (name, megabytes) => {
      const fd = openSync(join(dir, name), 'a');
      for (let i = 0; i < megabytes; i++) writeSync(fd, block);
      closeSync(fd);
    };
    grow('ScanPro.log', Math.ceil(sizeMb / 2));
    grow('ScanPro.1.log', Math.ceil(sizeMb / 4));
    grow('Scan3D.1.log', Math.ceil(sizeMb / 4));
  }

  if (serviceLog && existsSync(serviceLog)) {
    copyFileSync(serviceLog, join(dir, basename(serviceLog)));
    const rotated = serviceLog.replace(/\.log$/, '.1.log');
    if (existsSync(rotated)) writeFileSync(join(dir, basename(rotated)), readFileSync(rotated));
  }
}
