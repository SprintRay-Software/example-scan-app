// The `logs.collect` command (§9): prepare a bundle, and send it.
//
// The logs are generated (./sample-logs.js); everything after that — the choice of files, the size
// rules, the upload — is what a real client does.

import { copyFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import { collectLogs, parseCollectParams } from './collect.js';
import { writeSampleLogs } from './sample-logs.js';
import { uploadBundle } from './upload.js';

const pad = (n, width = 2) => String(n).padStart(width, '0');

function stamp(date) {
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

/** This computer's time zone. The logs carry local times without one. */
export function describeTimeZone(date = new Date()) {
  const minutes = -date.getTimezoneOffset();
  const size = Math.abs(minutes);
  const offset = `UTC${minutes < 0 ? '-' : '+'}${pad(Math.floor(size / 60))}:${pad(size % 60)}`;
  return `${offset} (${Intl.DateTimeFormat().resolvedOptions().timeZone})`;
}

/** The one line that says what a reader of the bundle cannot see in it (§9.2). */
export function describeCollection({ skipped, shortened }) {
  const files = skipped.map((s) => `${s.path} ${s.reason}`).join(', ') || 'none';
  const ends = shortened.length > 0 ? `; only the end of: ${shortened.join(', ')}` : '';
  return `logs.collect: time zone ${describeTimeZone()}; skipped: ${files}${ends}`;
}

/**
 * @param {object} opts
 * @param {ReturnType<import('./api.js').createApi>} opts.api
 * @param {object} opts.time
 * @param {object} opts.timings
 * @param {object} opts.sim
 * @param {((msg: string) => void) & { file: string }} opts.log
 * @param {string} opts.scannerSerial
 * @param {() => boolean} opts.isUploadingScans  ScanPro is sending a scan right now
 * @param {(step: string) => Promise<void>} opts.reached
 */
export function createLogsCollect({ api, time, timings, sim, log, scannerSerial, isUploadingScans, reached }) {
  return {
    async prepare({ entry, signal }) {
      const params = parseCollectParams(entry.params);
      const startedAt = new Date();
      const checkpoint = () => {
        if (signal.aborted) throw signal.reason;
      };

      // A scan on its way to SprintRay goes first (§9.4). The lease is renewed meanwhile.
      const waitUntil = time.now() + timings.scanUploadWait;
      if (isUploadingScans()) log('logs.collect: waiting for a scan upload to finish');
      while (isUploadingScans() && time.now() < waitUntil) await time.sleep(1, signal);

      if (sim.slowCollectSeconds > 0) {
        log(`simulated: collecting takes ${sim.slowCollectSeconds} s`);
        await time.sleep(sim.slowCollectSeconds, signal);
      }

      const dir = join(entry.workDir, 'logs');
      if (!sim.noLogs) writeSampleLogs(dir, { serviceLog: log.file, sizeMb: sim.logSizeMb });
      const { zip, fileCount } = await collectLogs({
        dir,
        params,
        scanner: sim.scanner,
        checkpoint,
        // The folder is a made-up one, so the log with the new line in it is copied there again.
        note: (collection) => {
          log(describeCollection(collection));
          copyFileSync(log.file, join(dir, basename(log.file)));
        },
      });
      await reached('collecting');
      checkpoint();

      log(`logs.collect: ${fileCount} files, ${zip.length} bytes`);
      return { zip, fileName: `Support_${stamp(startedAt)}_${sim.scanner === 'none' ? 'NOSERIAL' : scannerSerial}.zip` };
    },

    upload: async ({ fileName, zip, signal, onUploaded }) => ({
      logBundleId: await uploadBundle({ api, time, timings, log, fileName, zip, signal, onUploaded }),
    }),
  };
}
