// Runs one command from the lease to the final report (§8), and finishes what an earlier process
// left behind.
//
// Every path out of here is one of these words:
//   finished   the server has the result
//   lost       the command is not ours any more (LEASE_LOST, COMMAND_NOT_FOUND), or never started
//   disabled   SprintRay switched this computer off
//   stopped    the service is going down; the journal, if it is still there, is for the next start

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import { describeAnswer } from './api.js';
import { CommandFailure, Stopped, toFailure } from './errors.js';
import { failureDelay } from './time.js';

const WORK_DIR_PREFIX = 'scanpro-remote-';
const LOST_CODES = new Set(['LEASE_LOST', 'COMMAND_NOT_FOUND']);

const isLost = (answer) => answer.kind === 'refused' && LOST_CODES.has(answer.code);

/**
 * @param {object} opts
 * @param {ReturnType<import('./api.js').createApi>} opts.api
 * @param {ReturnType<import('./journal.js').openJournal>} opts.journal
 * @param {object} opts.time
 * @param {object} opts.timings
 * @param {(msg: string) => void} opts.log
 * @param {string} opts.tempRoot
 * @param {(step: string) => void|Promise<void>} opts.reached  where the simulator crashes or cuts the network
 * @param {Record<string, { prepare: Function, upload: Function }>} opts.handlers  the commands this
 *   version can run. A type that is not a key here is never executed.
 */
export function createExecutor({ api, journal, time, timings, log, tempRoot, reached, handlers }) {
  const stopping = new AbortController();
  let current = null; // { entry, work, done }

  // Removed by its own name, never by what a file says alone: this is an rm -r.
  function removeWorkDir(entry) {
    if (!entry.workDir || basename(entry.workDir) !== `${WORK_DIR_PREFIX}${entry.commandId}`) return;
    try {
      rmSync(entry.workDir, { recursive: true, force: true });
    } catch (err) {
      // A file that is held open must not keep the report, and with it every later command, waiting.
      log(`command ${entry.commandId}: the temporary files could not be removed (${err.code})`);
    }
  }

  function forget(entry) {
    removeWorkDir(entry);
    journal.clear();
  }

  // One status update. `running`, `renew` and `result` are the same PATCH (§4.3, §4.4).
  async function update(call, entry, payload, signal) {
    const answer = await api.update(call, entry.commandId, payload, { signal });
    const cancel = answer.kind === 'ok' && answer.body.cancelRequested ? ', cancel requested' : '';
    log(`command ${entry.commandId}: ${payload.status} -> ${describeAnswer(answer)}${cancel}`);
    return answer;
  }

  const running = (entry) => ({ leaseId: entry.leaseId, status: 'running' });

  // Ask to start. Nothing may be collected before the server says yes, and when it has not said so
  // by the end of the lease the attempt is given up.
  async function confirmStart(entry, leaseSeconds, signal) {
    const deadline = time.now() + leaseSeconds;
    for (;;) {
      const answer = await update('running', entry, running(entry), signal);
      if (answer.kind === 'ok') return answer.body;
      if (answer.kind === 'disabled') throw new Stopped('disabled');
      if (isLost(answer) || answer.code === 'COMMAND_NOT_RUNNING') throw new Stopped('lost');
      const wait =
        answer.kind === 'throttled' ? answer.retryAfter : answer.kind === 'gateway' ? timings.gatewayRetry : timings.startRetry;
      if (time.now() + wait >= deadline) {
        log(`command ${entry.commandId}: not confirmed within ${leaseSeconds} s, given up`);
        throw new Stopped('lost');
      }
      await time.sleep(wait, signal);
    }
  }

  // Keep the lease while `work` runs. A network fault never stops the work: only the server's word
  // that the lease is gone does (§4.3).
  async function keepLease(entry, work, signal) {
    let wait = timings.renewEvery;
    try {
      for (;;) {
        await time.sleep(wait, signal);
        const answer = await update('renew', entry, running(entry), signal);
        wait = timings.renewRetry;
        if (answer.kind === 'ok') {
          wait = timings.renewEvery;
          if (answer.body.cancelRequested) work.abort(new Stopped('cancelled'));
        } else if (answer.kind === 'disabled') work.abort(new Stopped('disabled'));
        else if (isLost(answer) || answer.code === 'COMMAND_NOT_RUNNING') work.abort(new Stopped('lost'));
        else if (answer.kind === 'throttled') wait = answer.retryAfter;
        else if (answer.kind === 'gateway') wait = timings.gatewayRetry;
      }
    } catch (err) {
      if (!signal.aborted) throw err;
    }
  }

  // Do `task(signal)` under a renewed lease and the 30-minute limit.
  async function underLease(entry, task) {
    const work = new AbortController();
    const lease = new AbortController();
    const onStop = () => work.abort(new Stopped('stopping'));
    if (stopping.signal.aborted) onStop();
    stopping.signal.addEventListener('abort', onStop, { once: true });
    const cancelLimit = time.after(timings.maxRun, () => work.abort(new Stopped('timeout')));
    const renewing = keepLease(entry, work, lease.signal);
    try {
      const value = await task(work.signal);
      if (work.signal.aborted) throw work.signal.reason;
      return value;
    } finally {
      cancelLimit();
      stopping.signal.removeEventListener('abort', onStop);
      lease.abort(new Stopped('stopping'));
      await renewing;
    }
  }

  // The upload of a prepared bundle; shared by the first try and by RESULT_NOT_VERIFIED.
  async function upload(entry, signal) {
    const zip = readFileSync(join(entry.workDir, entry.bundle.registration.file.name));
    return handlers[entry.type].upload({
      bundle: entry.bundle,
      zip,
      signal,
      confirmRunning: async () => {
        const answer = await update('running', entry, running(entry), signal);
        if (answer.kind === 'disabled') throw new Stopped('disabled');
        if (isLost(answer) || answer.code === 'COMMAND_NOT_RUNNING') throw new Stopped('lost');
      },
      onUploaded: () => reached('uploading'),
    });
  }

  const failed = (entry, failure) => ({
    leaseId: entry.leaseId,
    status: 'failed',
    retryable: failure.retryable,
    errorCode: failure.errorCode,
    errorMessage: failure.message.slice(0, 512),
  });

  // Send the final request until the server has it. The same body every time: it is in the journal,
  // so a restart in the middle sends that body too.
  async function report(entry, finalRequest) {
    let request = finalRequest;
    const save = () => {
      entry.phase = 'reporting';
      journal.write({ ...entry, finalRequest: request });
    };
    save();
    await reached('reporting');

    let failures = 0;
    let askedRunning = false;
    let uploadedAgain = false;
    let rejected = false;
    for (;;) {
      const answer = await update('result', entry, request, stopping.signal);

      if (answer.kind === 'ok') {
        await reached('reported');
        forget(entry);
        return 'finished';
      }
      if (answer.kind === 'disabled' || isLost(answer)) {
        forget(entry);
        return answer.kind === 'disabled' ? 'disabled' : 'lost';
      }
      if (answer.kind === 'throttled') {
        await time.sleep(answer.retryAfter, stopping.signal);
        continue;
      }
      if (answer.kind === 'gateway') {
        await time.sleep(timings.gatewayRetry, stopping.signal);
        continue;
      }

      if (answer.code === 'COMMAND_NOT_RUNNING') {
        // Say `running` once and go by what comes back: still ours, or over.
        const again = askedRunning ? answer : await update('running', entry, running(entry), stopping.signal);
        askedRunning = true;
        if (again.kind === 'ok') continue;
        if (again.kind === 'disabled' || again.kind === 'refused') {
          forget(entry);
          return again.kind === 'disabled' ? 'disabled' : 'lost';
        }
        askedRunning = false; // that one did not get through; ask again after the wait
      } else if (answer.code === 'RESULT_NOT_VERIFIED') {
        // The server does not find the bundle: upload it once more, then stop claiming success.
        let failure = new CommandFailure('E_UPLOAD_FAILED', 'the log bundle was not found after two uploads');
        if (!uploadedAgain) {
          uploadedAgain = true;
          try {
            await underLease(entry, (signal) => upload(entry, signal));
            continue;
          } catch (err) {
            if (err instanceof Stopped && err.why !== 'timeout') {
              if (err.why === 'stopping') throw err;
              if (err.why === 'cancelled') {
                request = { leaseId: entry.leaseId, status: 'cancelled' };
                save();
                continue;
              }
              forget(entry);
              return err.why;
            }
            // The zip did not survive the restart, or the upload failed again.
            failure = err instanceof CommandFailure ? err : new CommandFailure('E_UPLOAD_FAILED', 'the log bundle cannot be uploaded again');
          }
        }
        request = failed(entry, failure);
        save();
        continue;
      } else if (answer.kind === 'refused') {
        // The request itself is wrong, and will be wrong every time. The contract names no way out;
        // without one this computer would never claim again. Report a plain failure, then let go.
        if (rejected) {
          forget(entry);
          return 'lost';
        }
        rejected = true;
        request = failed(entry, new CommandFailure('E_INTERNAL', `the result was refused: ${describeAnswer(answer)}`));
        save();
        continue;
      }

      failures += 1;
      const wait = failureDelay(time, failures);
      log(`command ${entry.commandId}: the result waits ${wait.toFixed(0)} s for the next try`);
      await time.sleep(wait, stopping.signal);
    }
  }

  async function execute(entry, leaseSeconds) {
    let finalRequest;
    try {
      const started = await confirmStart(entry, leaseSeconds, stopping.signal);
      entry.phase = 'running';
      journal.write(entry);
      await reached('running');
      if (started.cancelRequested) throw new Stopped('cancelled');

      const result = await underLease(entry, async (signal) => {
        const handler = handlers[entry.type];
        if (!handler) throw new CommandFailure('E_INVALID_PARAMS', `this version cannot run ${entry.type}`);
        mkdirSync(entry.workDir, { recursive: true });
        const { zip, bundle } = await handler.prepare({ entry, signal });
        entry.bundle = bundle;
        writeFileSync(join(entry.workDir, bundle.registration.file.name), zip);
        journal.write(entry);
        const { alreadyReceived } = await upload(entry, signal);
        // Uploaded by an earlier execution: what it sent is not known here, only that it is there.
        return alreadyReceived ? { bundleId: entry.commandId } : bundle.result;
      });

      entry.phase = 'uploaded';
      entry.result = result;
      journal.write(entry);
      await reached('uploaded');
      finalRequest = { leaseId: entry.leaseId, status: 'succeeded', result };
    } catch (err) {
      if (err instanceof Stopped) {
        log(`command ${entry.commandId}: stopped (${err.why})`);
        if (err.why === 'stopping') throw err;
        if (err.why === 'lost' || err.why === 'disabled') {
          forget(entry);
          return err.why;
        }
        removeWorkDir(entry);
        finalRequest =
          err.why === 'cancelled'
            ? { leaseId: entry.leaseId, status: 'cancelled' }
            : failed(entry, new CommandFailure('E_TIMEOUT', `stopped after ${timings.maxRun} s`));
      } else {
        const failure = toFailure(err);
        log(`command ${entry.commandId}: failed, ${failure.errorCode} — ${failure.message}`);
        finalRequest = failed(entry, failure);
      }
    }
    return report(entry, finalRequest);
  }

  async function track(entry, job) {
    const done = job().catch((err) => {
      if (err instanceof Stopped && err.why === 'stopping') return 'stopped';
      throw err;
    });
    current = { entry, done };
    try {
      return await done;
    } finally {
      current = null;
    }
  }

  const interrupted = (entry) => failed(entry, new CommandFailure('E_INTERRUPTED', 'the local server stopped while the command was running'));

  return {
    get current() {
      return current?.entry ?? null;
    },

    /** Execute a command that was just claimed. The journal is written before anything else (§8.1). */
    run(command) {
      const entry = {
        commandId: command.commandId,
        leaseId: command.leaseId,
        type: command.type,
        params: command.params ?? {},
        claimedAt: new Date().toISOString(),
        phase: 'claimed',
        workDir: join(tempRoot, `${WORK_DIR_PREFIX}${command.commandId}`),
      };
      journal.write(entry);
      return track(entry, async () => {
        await reached('claimed');
        return execute(entry, Number(command.leaseSeconds) > 0 ? Number(command.leaseSeconds) : 60);
      });
    },

    /** Finish what the last process left (§8.3). Returns null when there was nothing. */
    async recover() {
      const entry = journal.read();
      if (!entry) return null;
      log(`journal: found command ${entry.commandId} in phase ${entry.phase}`);
      return track(entry, () => {
        if (entry.phase === 'reporting') return report(entry, entry.finalRequest);
        if (entry.phase === 'uploaded') {
          return report(entry, { leaseId: entry.leaseId, status: 'succeeded', result: entry.result });
        }
        removeWorkDir(entry);
        return report(entry, interrupted(entry));
      });
    },

    /**
     * The service is going down. Stop the work and, when it was still being done, try to say so
     * within the grace period; whatever does not get through is the next start's to finish.
     */
    async stop() {
      const job = current;
      stopping.abort(new Stopped('stopping'));
      if (!job) return;
      await job.done.catch(() => {});
      const entry = journal.read();
      if (!entry || (entry.phase !== 'claimed' && entry.phase !== 'running')) return;
      removeWorkDir(entry);
      const grace = new AbortController();
      const cancel = time.after(timings.shutdownGrace, () => grace.abort(new Stopped('stopping')));
      try {
        const answer = await update('result', entry, interrupted(entry), grace.signal);
        if (answer.kind === 'ok' || isLost(answer) || answer.kind === 'disabled') journal.clear();
      } catch {
        log('no time left to report the interruption; the next start will');
      } finally {
        cancel();
      }
    },
  };
}
