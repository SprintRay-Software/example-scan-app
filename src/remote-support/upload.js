// The upload of a log bundle (§4.6, §9.4): get a link, PUT the zip, done. There is nothing to
// confirm; the server looks for the file when the command is reported as succeeded.

import { describeAnswer } from './api.js';
import { CommandFailure, Stopped } from './errors.js';

const ATTEMPTS = 5; // of one step, when the network or the server fails
const LINKS = 2; // the storage refuses a link that has expired; a new one is worth one more try

/**
 * @param {object} opts
 * @param {ReturnType<import('./api.js').createApi>} opts.api
 * @param {object} opts.time
 * @param {object} opts.timings
 * @param {(msg: string) => void} opts.log
 * @param {string} opts.fileName
 * @param {Buffer} opts.zip
 * @param {AbortSignal} opts.signal
 * @param {() => Promise<void>} [opts.onUploaded]  the zip is stored, nobody has been told yet
 * @returns {Promise<string>}  the id of the bundle
 */
export async function uploadBundle({ api, time, timings, log, fileName, zip, signal, onUploaded = async () => {} }) {
  // One step, repeated while the fault is not the request's. Being told to slow down is not a failure.
  async function step(name, call) {
    for (let failures = 0; ; ) {
      const answer = await call();
      log(`log bundle: ${name} -> ${describeAnswer(answer)}`);
      if (answer.kind === 'throttled') {
        await time.sleep(answer.retryAfter, signal);
        continue;
      }
      if (answer.kind === 'disabled') throw new Stopped('disabled');
      if (answer.kind !== 'network' && answer.kind !== 'server') return answer;
      failures += 1;
      if (failures >= ATTEMPTS) {
        throw new CommandFailure('E_UPLOAD_FAILED', `${name} failed ${failures} times, last: ${describeAnswer(answer)}`);
      }
      await time.sleep(timings.uploadRetry, signal);
    }
  }

  for (let links = 1; ; links++) {
    const link = await step('upload link', () => api.uploadLink(fileName, { signal }));
    if (link.kind !== 'ok') throw new CommandFailure('E_UPLOAD_FAILED', `the upload link was refused: ${describeAnswer(link)}`);
    const { id, uploadUrl } = link.body;
    if (!id || typeof id !== 'string' || typeof uploadUrl !== 'string') {
      throw new CommandFailure('E_UPLOAD_FAILED', 'the answer holds no id or no uploadUrl');
    }

    const put = await step('PUT', () => api.putBundle(uploadUrl, zip, { signal }));
    if (put.kind === 'ok') {
      log(`log bundle: ${id} is stored`);
      await onUploaded();
      return id;
    }
    if (put.status !== 403 || links === LINKS) {
      throw new CommandFailure('E_UPLOAD_FAILED', `PUT was refused: HTTP ${put.status}`);
    }
  }
}
