// When to call `claim` (§4.2, §7). There is one queue of reasons and one timer.
//
// Polling never stops, it only changes pace, so there is no "start polling when MQTT is down": the
// next claim is always planned, and a notification, a reconnect or a finished command merely moves
// it forward. Three things hold it back, whatever the reason for the claim: a command in progress,
// the 5 s between two claims, and a wait the server asked for (429).

import { describeAnswer } from './api.js';
import { failureDelay } from './time.js';

const DEFAULT_SCHEDULE = Object.freeze({ mqttEnabled: true, nextPollAfterSeconds: 60, fallbackPollSeconds: 60, spreadSeconds: 5 });
const RANGES = Object.freeze({ nextPollAfterSeconds: [5, 3600], fallbackPollSeconds: [30, 3600], spreadSeconds: [1, 600] });

/** The schedule to go by after a response: known values, kept inside the contract's ranges. */
export function mergeSchedule(current, received) {
  const next = { ...current };
  if (!received || typeof received !== 'object') return next;
  if (typeof received.mqttEnabled === 'boolean') next.mqttEnabled = received.mqttEnabled;
  for (const [key, [min, max]] of Object.entries(RANGES)) {
    if (Number.isFinite(received[key])) next[key] = Math.min(max, Math.max(min, received[key]));
  }
  return next;
}

/**
 * @param {object} opts
 * @param {object} opts.time
 * @param {object} opts.timings
 * @param {(msg: string) => void} opts.log
 * @param {(signal: AbortSignal) => Promise<object>} opts.claim  the request; an api.js answer
 * @param {() => boolean} opts.isMqttStable
 * @param {() => string} opts.describeMqtt   for the log line of a claim
 * @param {(command: object) => Promise<string>} opts.onCommand   run it; resolves to the executor's word
 * @param {(answered: boolean) => void} opts.onSettled            after every claim, before its command
 *   runs; false when it failed
 * @param {() => void} opts.onDeviceDisabled
 */
export function createClaims({ time, timings, log, claim, isMqttStable, describeMqtt, onCommand, onSettled, onDeviceDisabled }) {
  let schedule = { ...DEFAULT_SCHEDULE };
  let wanted = null; // a reason to claim now
  let retry = null; // { at, trigger } after a failure
  let soon = null; // { at, trigger }: one drawn time instead of the usual pace
  let heldUntil = -Infinity;
  let lastAt = -Infinity;
  let jitter = 1;
  let failures = 0;
  let busy = true; // until start(): the journal may hold a command
  let inFlight = false;
  let dormant = false; // the device is switched off
  let last = null; // for the snapshot
  const stopping = new AbortController();
  let cancelTimer = null;

  function interval() {
    const { nextPollAfterSeconds: next, fallbackPollSeconds: fallback } = schedule;
    return (isMqttStable() ? next : Math.min(next, fallback)) * jitter;
  }

  function plan() {
    let at;
    let trigger = 'poll';
    if (dormant) {
      if (retry) ({ at, trigger } = retry);
      else at = lastAt + timings.disabledRetry;
    } else if (wanted) {
      at = -Infinity;
      trigger = wanted;
    } else if (soon || retry) ({ at, trigger } = !retry || soon?.at < retry.at ? soon : retry);
    else at = lastAt + interval();
    return { at: Math.max(at, lastAt + timings.claimMinInterval, heldUntil), trigger };
  }

  // MQTT came or went, which makes the pace the quick one. By that pace the next claim is usually
  // overdue, on every computer that lost the same broker. So its time is drawn (§5.2, §7).
  function draw(seconds, trigger) {
    const now = time.now();
    const at = now + time.between(0, seconds);
    const due = lastAt + interval();
    const drawn = due > now && due < at ? { at: due, trigger: 'poll' } : { at, trigger };
    // A connection that keeps dropping must not put off a claim that is already planned.
    if (!soon || drawn.at < soon.at) soon = drawn;
    arm();
  }

  function arm() {
    cancelTimer?.();
    cancelTimer = null;
    if (busy || inFlight || stopping.signal.aborted) return;
    const { at, trigger } = plan();
    cancelTimer = time.after(at - time.now(), () => run(trigger));
  }

  async function run(trigger) {
    cancelTimer = null;
    if (busy) return; // no claim while the journal is there: it could take our own lease back (§7)
    inFlight = true;
    wanted = null;
    retry = null;
    soon = null;
    lastAt = time.now();
    jitter = time.between(0.9, 1.1);

    // Why this claim is made, and how MQTT is doing, is for the log only: the request does not say (§13).
    const why = `${trigger}, mqtt ${describeMqtt()}`;
    let answer;
    try {
      answer = await claim(stopping.signal);
    } catch {
      return; // the service is stopping
    } finally {
      inFlight = false;
    }
    const command = answer.kind === 'ok' ? answer.body.command : null;
    last = { trigger, answer: describeAnswer(answer), commandId: command?.id ?? null, at: new Date().toISOString() };
    log(`claim (${why}) -> ${describeAnswer(answer)}${answer.kind === 'ok' ? `, command ${command ? command.id : 'null'}` : ''}`);

    if (answer.kind === 'ok') {
      failures = 0;
      schedule = mergeSchedule(schedule, answer.body.schedule);
      if (dormant) log('this computer is switched on again');
      dormant = false;
      // Before anything else hears of the answer: what onSettled does to MQTT plans claims too.
      if (command) busy = true;
      onSettled(true);
      if (command) {
        const outcome = await onCommand(command);
        busy = false;
        if (outcome === 'stopped') return;
        // After any other end ask for the next one, until there is none.
        if (!dormant) wanted = 'next';
      }
    } else if (answer.kind === 'disabled') {
      onDeviceDisabled();
      arm();
      return;
    } else if (answer.kind === 'throttled') {
      heldUntil = time.now() + answer.retryAfter;
      wanted ??= trigger;
    } else if (answer.kind === 'gateway') {
      log('the gateway refused the key or does not know the route; next try in an hour');
      heldUntil = time.now() + timings.gatewayRetry;
      wanted ??= trigger;
    } else {
      failures += 1;
      retry = { at: time.now() + failureDelay(time, failures), trigger };
    }
    if (answer.kind !== 'ok' && !dormant) onSettled(false);
    arm();
  }

  return {
    get schedule() {
      return schedule;
    },

    snapshot() {
      const planned = busy || inFlight || stopping.signal.aborted ? null : plan();
      return {
        schedule,
        last,
        failures,
        dormant,
        next: planned ? { trigger: planned.trigger, inSeconds: Math.max(0, Math.round(planned.at - time.now())) } : null,
      };
    },

    /** The journal is empty: claiming may begin. */
    start() {
      busy = false;
      wanted = 'startup';
      arm();
    },

    /** There is a reason to claim now. While one is waiting or a command runs, reasons merge. */
    want(trigger) {
      if (dormant) return;
      if (busy) log(`claim (${trigger}) noted; a command is running`);
      // After the running command comes a claim anyway, so the note needs no memory of its own.
      else wanted = wanted ?? trigger;
      if (!busy) arm();
    },

    /** MQTT is connected, for the first time or again: ask what was missed, somewhere in the spread. */
    mqttSubscribed() {
      draw(schedule.spreadSeconds, 'resync');
    },

    /** MQTT is gone: poll for the first time somewhere inside the fallback interval. */
    mqttLost() {
      if (failures === 0) draw(schedule.fallbackPollSeconds, 'poll');
      // Claims are failing: that wait stands, and a claim for the lost connection has no more use.
      else soon = null;
      arm();
    },

    /** Something the pace depends on changed. */
    replan: arm,

    /** SprintRay switched this computer off: one claim a day, for nothing else (§10). */
    sleepUntilEnabled() {
      dormant = true;
      wanted = null;
      retry = null;
      soon = null;
      arm();
    },

    stop() {
      stopping.abort(new Error('stopping'));
      cancelTimer?.();
    },
  };
}
