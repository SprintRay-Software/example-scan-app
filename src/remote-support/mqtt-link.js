// The MQTT connection: CONNECT, subscribe, notice when it is gone, come back (§5, §6).
//
// MQTT.js speaks the protocol; the rules are here. Its own reconnect is off (`reconnectPeriod: 0`)
// because the contract says when to come back, with which credentials and when not to at all, and a
// new client object is made for every connection. Two of its defaults are not the contract's:
//   - it gives up on a silent connection after 1.5 keep alives; the contract allows 10 s after the
//     PINGREQ, so the PINGRESP is timed here;
//   - it acknowledges a message after telling us about it, so the work a message starts is put off
//     until the PUBACK is out (§5.3).
//
// A connection has a `generation`. Everything a connection reports is checked against the current
// one, so an old socket — above all the DISCONNECT 0x8E it gets when its successor takes over the
// client id — cannot touch the state of the new one (§6.4).
//
// The states are the values of `mqttState` in the claim request: connected (and subscribed),
// disconnected, conflict, disabled.

import { describeAnswer, errorName } from './api.js';

const REFUSED_CODES = new Set([0x85, 0x86, 0x87]);
const SESSION_TAKEN_OVER = 0x8e;
const GOODBYE_SECONDS = 2;

const hex = (code) => `0x${Number(code).toString(16).padStart(2, '0')}`;

/** The upper end of the random part of the n-th wait (§6.2). */
export function backoffCeiling(attempt, spreadSeconds) {
  return Math.min(Math.max(120, spreadSeconds), spreadSeconds * 2 ** Math.min(attempt, 30));
}

// The credentials response, with the contract's current values for a number that is missing. The
// strings are used as they are and never taken apart (§2).
function readCredentials(body, receivedAt) {
  const strings = ['host', 'clientId', 'username', 'topic'];
  if (!strings.every((key) => typeof body[key] === 'string' && body[key] !== '')) return null;
  const seconds = (key, fallback) => (Number(body[key]) > 0 ? Number(body[key]) : fallback);
  const expiresIn = seconds('expiresInSeconds', 86_400);
  return {
    host: body.host,
    port: seconds('port', 443),
    alpn: body.alpn,
    clientId: body.clientId,
    username: body.username,
    topic: body.topic,
    keepAlive: seconds('keepAliveSeconds', 60),
    sessionExpiry: seconds('sessionExpirySeconds', 3600),
    expiresIn,
    renewAfter: seconds('renewAfterSeconds', expiresIn * 0.85),
    receivedAt,
  };
}

/**
 * @param {object} opts
 * @param {typeof import('mqtt').MqttClient} opts.MqttClient
 * @param {ReturnType<import('./api.js').createApi>} opts.api
 * @param {ReturnType<import('./network.js').createNetwork>} opts.network
 * @param {object} opts.time
 * @param {object} opts.timings
 * @param {() => number} opts.spreadSeconds   from the latest schedule
 * @param {((msg: string) => void) & { hide: (s: string) => void }} opts.log
 * @param {() => void} opts.onSubscribed      after every connection, first or not
 * @param {() => void} opts.onNotification
 * @param {() => void} opts.onLost            it is gone; after a renewal only when the new one fails
 * @param {() => void} opts.onStable
 * @param {() => void} opts.onDeviceDisabled
 */
export function createMqttLink({
  MqttClient, api, network, time, timings, spreadSeconds, log,
  onSubscribed, onNotification, onLost, onStable, onDeviceDisabled,
}) {
  let state = 'disconnected';
  let error; // why there is no connection, in the contract's `mqttError` spelling
  let stable = false;
  let generation = 0;
  let client = null;
  let credentials = null; // memory only (§3.3)
  let subscribedTopic = null;
  let attempt = 0; // the n of §6.2
  let refusals = 0;
  let running = false;
  let announced = false; // onSubscribed was called, and no onLost since
  let held = false; // the wait before the next try is one that nothing may cut short
  let pending = null; // stops what a connection is waiting for: the credentials, the socket

  const timers = {}; // name -> cancel
  const setTimer = (name, seconds, fn) => {
    timers[name]?.();
    timers[name] = time.after(seconds, () => {
      delete timers[name];
      fn();
    });
  };
  const clearTimer = (name) => {
    timers[name]?.();
    delete timers[name];
  };
  const clearTimers = () => Object.keys(timers).forEach(clearTimer);

  // Leave the current connection behind: from here on nothing it says is heard.
  function detach() {
    generation += 1;
    stable = false;
    clearTimers();
    pending?.abort(new Error('no longer wanted'));
    pending = null;
    const old = client;
    client = null;
    return old;
  }

  // Say goodbye with reason 0x00 and no properties, which leaves the session expiry as it is.
  function sayGoodbye(old) {
    return new Promise((resolve) => {
      if (!old) {
        resolve();
        return;
      }
      const cancel = time.after(GOODBYE_SECONDS, () => {
        old.stream.destroy();
        resolve();
      });
      old.end(false, { reasonCode: 0 }, () => {
        cancel();
        resolve();
      });
    });
  }

  function reconnectIn(seconds, why) {
    log(`mqtt: attempt ${attempt} in ${seconds.toFixed(1)} s${why ? ` (${why})` : ''}`);
    setTimer('retry', seconds, connect);
  }

  function lost() {
    if (!announced) return;
    announced = false;
    onLost();
  }

  const backoff = () => 1 + time.between(0, backoffCeiling(attempt++, spreadSeconds()));

  // The connection, or the try to make one, failed.
  function down(gen, reason, { refused = false, takenOver = false, wait } = {}) {
    if (gen !== generation || !running) return;
    log(`mqtt: ${state === 'connected' ? 'disconnected' : 'no connection'}, ${reason}`);
    detach()?.stream.destroy();
    error = reason;

    if (takenOver) {
      // Another local server on this computer has the connection. Taking it back at once would only
      // make the two throw each other out in turns.
      state = 'conflict';
      reconnectIn(timings.conflictRetry, 'another client uses this client id');
    } else {
      state = 'disconnected';
      if (refused) {
        credentials = null;
        refusals += 1;
      }
      const cooling = refused && refusals >= 2;
      held = cooling || wait !== undefined;
      reconnectIn(
        wait ?? (cooling ? timings.credentialsCooldown : 0) + backoff(),
        cooling ? 'the credentials were refused twice' : undefined
      );
    }
    lost();
  }

  function goDisabled(why) {
    const old = detach();
    state = 'disabled';
    error = undefined;
    credentials = null;
    log(`mqtt: switched off by SprintRay (${why})`);
    sayGoodbye(old);
    lost();
  }

  // Resolves to nothing when the connection it was for is no longer wanted.
  async function fetchCredentials() {
    pending = new AbortController();
    let answer;
    try {
      answer = await api.mqttCredentials({ signal: pending.signal });
    } catch {
      return {};
    }
    log(`mqtt: credentials -> ${describeAnswer(answer)}`);
    if (answer.kind !== 'ok') return { answer };
    log.hide(answer.body.username);
    const fresh = readCredentials(answer.body, time.now());
    return fresh ? { fresh } : { answer: { kind: 'server', status: 'incomplete' } };
  }

  const expired = (c) => time.now() >= c.receivedAt + c.expiresIn;

  async function connect() {
    const gen = ++generation;
    held = false;
    if (!credentials || expired(credentials)) {
      const { answer, fresh } = await fetchCredentials();
      if (gen !== generation || !running) return;
      if (!fresh) {
        if (answer.code === 'MQTT_DISABLED') goDisabled('mqtt-credentials');
        else if (answer.kind === 'disabled') onDeviceDisabled();
        else {
          const wait = { gateway: timings.gatewayRetry, throttled: answer.retryAfter }[answer.kind];
          down(gen, `credentials_${answer.kind === 'network' ? answer.error : answer.status}`, { wait });
        }
        return;
      }
      credentials = fresh;
    }
    const c = credentials;

    pending = new AbortController();
    let socket;
    try {
      socket = await network.connect({ host: c.host, port: c.port, alpn: c.alpn }, timings.connectTimeout, pending.signal);
    } catch (err) {
      down(gen, errorName(err));
      return;
    }
    if (gen !== generation || !running) {
      socket.destroy();
      return;
    }
    talk(gen, c, socket);
  }

  function talk(gen, c, socket) {
    const mqtt = new MqttClient(() => socket, {
      protocolVersion: 5,
      clientId: c.clientId,
      username: c.username,
      clean: false,
      keepalive: c.keepAlive,
      properties: { sessionExpiryInterval: timings.sessionExpiry ?? c.sessionExpiry },
      connectTimeout: timings.connackTimeout * time.secondMs,
      reconnectPeriod: 0,
      resubscribe: false,
      log: () => {}, // its debug log prints the username
      timerVariant: {
        set: (fn, ms) => setInterval(fn, (ms / 1000) * time.secondMs),
        clear: (id) => clearInterval(id),
      },
    });
    client = mqtt;
    let accepted = false;
    const current = () => gen === generation;

    mqtt.on('error', (err) => {
      if (!accepted && typeof err.code === 'number') {
        down(gen, `connack_${hex(err.code)}`, { refused: REFUSED_CODES.has(err.code) });
      } else if (/connack timeout/.test(err.message)) down(gen, 'connack_timeout');
      else {
        const reason = typeof err.code === 'number' ? `mqtt_${hex(err.code)}` : errorName(err);
        down(gen, reason, { refused: !accepted && reason === 'connection_reset' }); // see 'close'
      }
    });

    mqtt.on('disconnect', ({ reasonCode = 0 }) => {
      down(gen, `disconnect_${hex(reasonCode)}`, {
        refused: REFUSED_CODES.has(reasonCode),
        takenOver: reasonCode === SESSION_TAKEN_OVER,
      });
    });

    // TLS was up and the server hung up without a CONNACK: that is how it refuses credentials it
    // cannot even read.
    mqtt.on('close', () => down(gen, accepted ? 'connection_closed' : 'no_connack', { refused: !accepted }));

    mqtt.on('packetsend', (packet) => {
      if (packet.cmd === 'pingreq' && current()) setTimer('ping', timings.pingTimeout, () => down(gen, 'ping_timeout'));
    });
    mqtt.on('packetreceive', (packet) => {
      if (packet.cmd === 'pingresp' && current()) clearTimer('ping');
    });

    mqtt.on('message', (topic, payload) => {
      if (!current()) return;
      // Only for the log. What arrived, in what order and how often makes no difference: every
      // message means "claim", and the command is whatever the claim returns.
      let ids = 'not readable';
      try {
        const { messageId, commandId, type } = JSON.parse(payload.toString('utf8'));
        ids = `messageId ${messageId}, commandId ${commandId}, type ${type}`;
      } catch {
        // an unknown shape is treated like any other message
      }
      log(`mqtt: notification received (${ids})`);
      setImmediate(() => current() && onNotification());
    });

    mqtt.on('connect', (connack) => {
      if (!current()) return;
      accepted = true;
      log(`mqtt: connected, sessionPresent=${connack.sessionPresent ? 1 : 0}, attempt ${attempt}`);
      // A session that is still there still has its subscription — if it is for this topic. After a
      // restart the topic of last time is not known, and subscribing again does no harm.
      if (connack.sessionPresent && subscribedTopic === c.topic) {
        established(c);
        return;
      }
      subscribedTopic = null;
      setTimer('suback', timings.subackTimeout, () => down(gen, 'suback_timeout'));
      mqtt.subscribe(c.topic, { qos: 1 }, (err, _granted, suback) => {
        if (!current()) return;
        clearTimer('suback');
        const code = suback?.granted?.[0];
        if (err || code >= 0x80) {
          down(gen, code >= 0x80 ? `suback_${hex(code)}` : 'suback_failed');
          return;
        }
        log('mqtt: subscribed');
        subscribedTopic = c.topic;
        established(c);
      });
    });
  }

  function established(c) {
    state = 'connected';
    announced = true;
    error = undefined;
    setTimer('stable', timings.stableAfter, () => {
      stable = true;
      attempt = 0;
      refusals = 0;
      log(`mqtt: stable for ${timings.stableAfter} s`);
      onStable();
    });
    const renewAfter = timings.renewAfter ?? c.renewAfter;
    setTimer('renew', Math.max(1, c.receivedAt + renewAfter - time.now()), renew);
    onSubscribed();
  }

  // New credentials first, then a goodbye, then the same client id again (§5.4). Until the new ones
  // are here the old connection keeps working.
  async function renew() {
    const gen = generation;
    const { answer, fresh } = await fetchCredentials();
    if (gen !== generation || !running) return;
    if (!fresh) {
      if (answer.code === 'MQTT_DISABLED') goDisabled('mqtt-credentials');
      else if (answer.kind === 'disabled') onDeviceDisabled();
      else setTimer('renew', timings.credentialsRetry, renew);
      return;
    }
    credentials = fresh;
    log('mqtt: reconnecting with new credentials');
    const old = detach();
    const mine = generation;
    state = 'disconnected';
    await sayGoodbye(old);
    if (mine === generation && running) connect();
  }

  return {
    get state() {
      return state;
    },
    get error() {
      return error;
    },
    /** Connected and subscribed for long enough to rely on it. */
    get stable() {
      return stable;
    },
    snapshot: () => ({ state, error: error ?? null, stable, attempt, refusals, hasCredentials: Boolean(credentials) }),

    get running() {
      return running;
    },

    /**
     * Follow `schedule.mqttEnabled` (§5.5). The first call starts the link, and the first
     * connection does not wait.
     */
    follow(enabled) {
      if (!enabled) {
        if (!running) state = 'disabled';
        else if (state !== 'disabled') goDisabled('schedule');
        running = true;
        return;
      }
      if (running && state !== 'disabled') return;
      log(running ? 'mqtt: switched on again by SprintRay' : 'mqtt: starting');
      running = true;
      state = 'disconnected';
      connect();
    },

    /** The computer slept: whatever the socket says, the connection is gone (§6.1). */
    wake() {
      if (!running || held || state === 'disabled' || state === 'conflict') return;
      attempt = 0;
      down(generation, 'resumed_from_sleep');
    },

    /** An address changed: ask the server for a sign of life (§6.1). */
    probe() {
      if (state === 'connected') client?.sendPing();
    },

    /** There was no network and now there is: do not sit out a long wait (§6.2). */
    networkAvailable() {
      if (!running || !timers.retry || state !== 'disconnected' || held) return;
      attempt = 0;
      reconnectIn(backoff(), 'the network is back');
    },

    async stop() {
      running = false;
      announced = false;
      const old = detach();
      state = 'disconnected';
      await sayGoodbye(old);
    },
  };
}
