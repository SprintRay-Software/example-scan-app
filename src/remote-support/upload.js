// The three steps of a log bundle that belongs to a command (§9.4): register, PUT, confirm.
//
// `bundleId` is the command's id, so however often a command runs there is one bundle, and
// registering again simply replaces what is known about the file.

import { describeAnswer } from './api.js';
import { CommandFailure, Stopped } from './errors.js';

const ATTEMPTS = 5; // of one step, when the network or the server fails
const ROUNDS = 2; // from step 1; "the whole round at most once more"

/**
 * @param {object} opts
 * @param {ReturnType<import('./api.js').createApi>} opts.api
 * @param {object} opts.time
 * @param {object} opts.timings
 * @param {(msg: string) => void} opts.log
 * @param {object} opts.registration   body of step 1 without `sentAt`
 * @param {() => string} opts.sentAt
 * @param {Buffer} opts.zip
 * @param {AbortSignal} opts.signal
 * @param {() => Promise<void>} opts.confirmRunning  report `running` again; throws Stopped when the
 *   command is not ours any more
 * @param {() => Promise<void>} [opts.onUploaded]  the zip is stored, not yet confirmed
 * @returns {Promise<{ alreadyReceived: boolean }>}
 */
export async function uploadBundle({
  api, time, timings, log, registration, sentAt, zip, signal, confirmRunning, onUploaded = async () => {},
}) {
  const { bundleId } = registration;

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

  let last = '';
  let askedRunning = false;
  for (let round = 1; round <= ROUNDS; round++) {
    let registered = await step('register', () => api.registerBundle({ ...registration, sentAt: sentAt() }, { signal }));
    if (registered.code === 'COMMAND_NOT_RUNNING' && !askedRunning) {
      askedRunning = true;
      await confirmRunning();
      registered = await step('register', () => api.registerBundle({ ...registration, sentAt: sentAt() }, { signal }));
    }
    if (registered.kind !== 'ok') {
      const code = registered.code === 'BUNDLE_TOO_LARGE' ? 'E_PACKAGE_TOO_LARGE' : 'E_UPLOAD_FAILED';
      throw new CommandFailure(code, `register was refused: ${describeAnswer(registered)}`);
    }
    // An earlier execution finished the upload and died before it could say so.
    if (registered.body.status === 'received') return { alreadyReceived: true };

    const { uploadUrl, uploadHeaders = {} } = registered.body;
    if (typeof uploadUrl !== 'string') throw new CommandFailure('E_UPLOAD_FAILED', 'register returned no uploadUrl');
    const put = await step('PUT', () => api.putBundle(uploadUrl, uploadHeaders, zip, { signal }));
    if (put.kind !== 'ok') {
      last = `PUT was refused: HTTP ${put.status}${put.expired ? ' (link expired)' : ''}`;
      if (put.expired) continue;
      throw new CommandFailure('E_UPLOAD_FAILED', last);
    }
    await onUploaded();

    const confirmed = await step('confirm', () => api.confirmBundle(bundleId, { signal }));
    if (confirmed.kind === 'ok' && confirmed.body.status === 'received') return { alreadyReceived: false };
    last = confirmed.kind === 'ok' ? `confirm returned status ${confirmed.body.status}` : `confirm was refused: ${describeAnswer(confirmed)}`;
    // The server does not have the file, or not the one that was announced: start over.
    const again = confirmed.kind === 'ok' || ['BUNDLE_NOT_FOUND', 'OBJECT_NOT_FOUND', 'SIZE_MISMATCH'].includes(confirmed.code);
    if (!again) break;
  }
  throw new CommandFailure('E_UPLOAD_FAILED', last);
}
