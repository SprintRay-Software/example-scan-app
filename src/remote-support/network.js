// The network as this simulator lets the client see it.
//
// A real client has no such layer: it calls the HTTP library and opens a TLS socket. Here both go
// through one gate, so that a test can cut the network without touching the machine's. Cutting it
// behaves like pulling the cable, not like closing a connection: the socket stays open, nothing
// arrives any more, and it is up to the client to notice (§6.1).

import { Duplex } from 'node:stream';
import { connect as tlsConnect } from 'node:tls';

function networkError(code, message = code) {
  return Object.assign(new Error(message), { code });
}

// An open socket behind the gate. While the gate is shut, bytes wait on both sides, as they would
// in the TCP stacks; if it opens again in time they go through.
class GatedSocket extends Duplex {
  constructor(raw, gate) {
    super({ allowHalfOpen: false });
    this.raw = raw;
    this.gate = gate;
    this.waiting = []; // what happens once the gate opens
    gate.sockets.add(this);
    raw.on('data', (chunk) => this.through(() => !this.destroyed && this.push(chunk)));
    raw.on('end', () => this.through(() => this.finish()));
    raw.on('error', (err) => this.through(() => this.destroy(err)));
    raw.on('close', () => this.through(() => this.finish()));
  }

  through(fn) {
    if (this.gate.isShut()) this.waiting.push(fn);
    else fn();
  }

  // The far end closed. What it sent before that — a DISCONNECT with its reason — is still read.
  finish() {
    if (this.finished || this.destroyed) return;
    this.finished = true;
    this.push(null);
  }

  release() {
    for (const fn of this.waiting.splice(0)) fn();
  }

  _read() {}

  _write(chunk, encoding, callback) {
    this.through(() => (this.raw.destroyed ? callback(networkError('EPIPE')) : this.raw.write(chunk, encoding, callback)));
  }

  _final(callback) {
    this.through(() => this.raw.end());
    callback();
  }

  _destroy(err, callback) {
    this.gate.sockets.delete(this);
    // Dropped while the gate is shut: the far end cannot know, so it keeps believing in this
    // connection until the network is back or its own keep alive runs out.
    if (this.gate.isShut()) this.gate.orphans.add(this.raw);
    else this.raw.destroy();
    callback(err);
  }
}

/** Open a TLS connection the way §5.1 asks: TLS 1.2 or later, SNI, ALPN, a verified certificate. */
export function openTlsSocket({ host, port, alpn }, tlsOptions = {}) {
  const socket = tlsConnect({
    host,
    port,
    servername: host,
    ALPNProtocols: alpn ? [alpn] : undefined,
    minVersion: 'TLSv1.2',
    autoSelectFamily: true, // IPv6 and IPv4 are both tried; Node does so by itself only from 20 on
    ...tlsOptions,
  });
  return { socket, readyEvent: 'secureConnect' };
}

/**
 * @param {object} opts
 * @param {ReturnType<import('./time.js').createTime>} opts.time
 * @param {object} opts.sim     the switches (./sim.js). `loseResponse` is read here; `network` is only
 *   kept up to date, set() is what changes it
 * @param {(msg: string) => void} opts.log
 * @param {typeof openTlsSocket} [opts.openSocket]  replaced in tests that need no TLS
 */
export function createNetwork({ time, sim, log, openSocket = openTlsSocket }) {
  let mode = 'up';
  let cancelRestore = null;
  const restored = []; // resolvers waiting for the network to come back

  const gate = { sockets: new Set(), orphans: new Set(), isShut: () => mode !== 'up' };

  function set(next, seconds = null) {
    cancelRestore?.();
    cancelRestore = null;
    if (next !== mode) log(`simulated network: ${next}${seconds ? ` for ${seconds} s` : ''}`);
    mode = next;
    Object.assign(sim, { network: next, networkSeconds: next === 'up' ? null : seconds });
    if (mode !== 'up' && seconds) cancelRestore = time.after(seconds, () => set('up'));
    if (mode !== 'down') for (const resolve of restored.splice(0)) resolve();
    if (mode === 'up') {
      for (const socket of [...gate.sockets]) socket.release();
      for (const raw of gate.orphans) raw.destroy();
      gate.orphans.clear();
    }
  }

  const aborted = (signal) =>
    new Promise((_, reject) => {
      if (signal.aborted) reject(signal.reason);
      else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });

  return {
    set,

    /** fetch(), read to the end. `call` names the request for the loseResponse switch. */
    async fetch(url, options, call) {
      if (mode === 'down') throw networkError('ENETUNREACH', 'the network is down (simulated)');
      const res = await fetch(url, options);
      const text = await res.text();
      if (sim.loseResponse === call) {
        sim.loseResponse = null;
        log(`simulated: the answer to "${call}" is lost`);
        await aborted(options.signal);
      }
      // Cut while the request was out: the answer waits for the network, or for the timeout.
      if (mode === 'down') {
        await Promise.race([new Promise((resolve) => restored.push(resolve)), aborted(options.signal)]);
      }
      return { status: res.status, headers: res.headers, text };
    },

    /**
     * Open the MQTT socket, TLS included. Rejects with a `code` when it cannot, or not in time, and
     * with the signal's reason when it is no longer wanted.
     */
    connect(address, timeoutSeconds, signal) {
      return new Promise((resolve, reject) => {
        const { socket, readyEvent } = gate.isShut() ? {} : openSocket(address);
        const settle = (fn, value) => {
          cancel();
          signal?.removeEventListener('abort', onAbort);
          socket?.removeListener('error', onError);
          socket?.removeListener(readyEvent, onReady);
          fn(value);
        };
        const giveUp = (reason) => {
          settle(reject, reason);
          socket?.on('error', () => {}); // it is being thrown away; whatever it says no longer matters
          socket?.destroy();
        };
        const onAbort = () => giveUp(signal.reason);
        const onError = (err) => settle(reject, err);
        const onReady = () => settle(resolve, new GatedSocket(socket, gate));
        const cancel = time.after(timeoutSeconds, () => giveUp(networkError('ETIMEDOUT')));
        signal?.addEventListener('abort', onAbort, { once: true });
        socket?.once('error', onError);
        socket?.once(readyEvent, onReady);
      });
    },

    close() {
      cancelRestore?.();
      for (const raw of gate.orphans) raw.destroy();
      gate.orphans.clear();
    },
  };
}
