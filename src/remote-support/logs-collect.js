// The `logs.collect` command (§9): prepare a bundle, and send it.
//
// The logs are generated (./sample-logs.js); everything after that — the choice of files, the size
// rules, the manifest, the registration — is what a real client does.

import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { buildDevice, isoWithOffset } from '../telemetry.js';
import { collectLogs, parseCollectParams } from './collect.js';
import { writeSampleLogs } from './sample-logs.js';
import { uploadBundle } from './upload.js';

const SCANPRO_NAME = 'ScanPro';

function stamp(date) {
  const pad = (n, width = 2) => String(n).padStart(width, '0');
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

// A path without the name of the account it belongs to.
const withoutHome = (path) => String(path).split(homedir()).join('%USERPROFILE%');

/**
 * @param {object} opts
 * @param {ReturnType<import('./api.js').createApi>} opts.api
 * @param {object} opts.time
 * @param {object} opts.timings
 * @param {object} opts.sim
 * @param {((msg: string) => void) & { file: string }} opts.log
 * @param {string} opts.deviceId      the one the command was claimed with
 * @param {{ version: string, installPath: string, build?: string }} opts.app
 * @param {string} opts.scannerSerial
 * @param {() => boolean} opts.isUploadingScans  ScanPro is sending a scan right now
 * @param {(step: string) => Promise<void>} opts.reached
 */
export function createLogsCollect({ api, time, timings, sim, log, deviceId, app, scannerSerial, isUploadingScans, reached }) {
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
      const scanner = sim.scanner === 'none' ? undefined : { serialNumber: scannerSerial };
      const collected = await collectLogs({
        dir,
        params,
        scanner: sim.scanner,
        checkpoint,
        manifest: (files) => ({
          bundleId: entry.commandId,
          kind: 'remote',
          createdAt: isoWithOffset(startedAt),
          utcOffsetMinutes: -startedAt.getTimezoneOffset(),
          app: { name: SCANPRO_NAME, version: app.version, ...(app.build ? { build: app.build } : {}) },
          ...(scanner ? { scanner } : {}),
          files,
        }),
      });
      await reached('collecting');
      checkpoint();

      const { zip, files, fileCount, missing, truncated } = collected;
      log(`logs.collect: ${fileCount} files, ${zip.length} bytes, ${missing.length} missing, ${truncated.length} truncated`);
      const { os } = await buildDevice(deviceId);
      return {
        zip,
        bundle: {
          registration: {
            bundleId: entry.commandId,
            kind: 'remote',
            occurredAt: isoWithOffset(startedAt),
            app: { name: SCANPRO_NAME, version: app.version, installPath: withoutHome(app.installPath) },
            // The service this stands in for runs on Windows only; that is what a development
            // machine without a value of its own in the contract's list reports.
            device: { deviceId, os: { platform: os.platform ?? 'windows', version: os.version } },
            ...(scanner ? { scanner } : {}),
            file: {
              name: `Support_${stamp(startedAt)}_${scanner ? scannerSerial : 'NOSERIAL'}_REMOTE.zip`,
              sizeBytes: zip.length,
              sha256: createHash('sha256').update(zip).digest('hex'),
              contentType: 'application/zip',
              entries: files,
            },
          },
          result: { bundleId: entry.commandId, sizeBytes: zip.length, fileCount, missing, truncated },
        },
      };
    },

    upload: ({ bundle, zip, signal, confirmRunning, onUploaded }) =>
      uploadBundle({
        api, time, timings, log, zip, signal, confirmRunning, onUploaded,
        registration: bundle.registration,
        sentAt: () => isoWithOffset(),
      }),
  };
}
