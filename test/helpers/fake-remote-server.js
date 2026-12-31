// SprintRay's side of the remote-command contract, small enough to read: the device routes, the log
// bundles, the object storage behind the upload URL, and an MQTT 5 broker with persistent sessions.
//
// It keeps the contract's promises (one lease at a time, a bundle only for a running command, no
// `succeeded` without a bundle), so a client that breaks a rule gets the error the real one gives.
// Tests push single answers in front of that with `answer(call, …)`.

import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { createServer as createTcpServer } from 'node:net';
import { inflateRawSync } from 'node:zlib';

const require = createRequire(import.meta.url);
const mqttPacket = createRequire(require.resolve('mqtt'))('mqtt-packet');

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

export const API_KEY = 'test-key-do-not-log';
export const USERNAME = 'scanos?x-amz-customauthorizer-signature=c2VjcmV0%3D&token=test-token-do-not-log';

export async function startFakeServer({ secondMs = 1000, mqttEnabled = true, broker = null, schedule = {} } = {}) {
  const commands = [];
  const bundles = new Map();
  const calls = []; // every request, in order
  const scripted = {}; // call -> answers to give first
  const state = { mqttEnabled, disabled: false, credentials: {} };
  const now = () => performance.now() / secondMs;

  const error = (status, code) => ({ status, body: { code, message: code } });

  function claim() {
    const open = commands.find((c) => (c.status === 'leased' || c.status === 'running') && c.leaseUntil > now());
    const next = open ? null : commands.find((c) => ['queued', 'leased', 'running'].includes(c.status));
    let command = null;
    if (next) {
      Object.assign(next, { status: 'leased', leaseId: randomUUID(), leaseUntil: now() + 60, attempt: next.attempt + 1 });
      command = {
        commandId: next.commandId, type: next.type, leaseId: next.leaseId, leaseSeconds: 60,
        attempt: next.attempt, params: next.params, expiresAt: '2027-07-20T08:00:00Z',
      };
    }
    return {
      status: 200,
      body: {
        command,
        schedule: { mqttEnabled: state.mqttEnabled, nextPollAfterSeconds: 900, fallbackPollSeconds: 60, spreadSeconds: 5, ...schedule },
        unknownField: 'must be ignored',
      },
    };
  }

  function update(commandId, body) {
    const c = commands.find((x) => x.commandId === commandId);
    if (!c) return error(404, 'COMMAND_NOT_FOUND');
    if (c.leaseId !== body.leaseId) return error(409, 'LEASE_LOST');
    if (c.final) return c.final === JSON.stringify(body) ? { status: 200, body: { status: c.status } } : error(409, 'COMMAND_NOT_RUNNING');
    if (body.status === 'running') {
      Object.assign(c, { status: 'running', leaseUntil: now() + 300, starts: c.starts + (c.status === 'running' ? 0 : 1) });
      return { status: 200, body: { status: 'running', leaseSeconds: 300, cancelRequested: c.cancelRequested } };
    }
    if (body.status === 'succeeded' && c.status !== 'running') return error(409, 'COMMAND_NOT_RUNNING');
    if (body.status === 'succeeded' && bundles.get(commandId)?.status !== 'received') return error(409, 'RESULT_NOT_VERIFIED');
    if (body.errorCode === 'E_INTERRUPTED') {
      Object.assign(c, { status: 'queued', leaseId: null });
      c.reports.push(body);
      return { status: 200, body: { status: 'failed' } };
    }
    Object.assign(c, { status: body.status, final: JSON.stringify(body) });
    c.reports.push(body);
    return { status: 200, body: { status: body.status } };
  }

  function register(body) {
    const c = commands.find((x) => x.commandId === body.bundleId);
    if (c?.status !== 'running') return error(409, 'COMMAND_NOT_RUNNING');
    if (bundles.get(body.bundleId)?.status === 'received') return { status: 200, body: { bundleId: body.bundleId, status: 'received' } };
    bundles.set(body.bundleId, { status: 'awaiting_upload', registration: body, object: null });
    return {
      status: 200,
      body: {
        bundleId: body.bundleId, status: 'awaiting_upload', uploadMethod: 'PUT',
        uploadUrl: `${server.url}/storage/${body.bundleId}?X-Amz-Signature=signature-do-not-log`,
        uploadHeaders: { 'Content-Type': 'application/zip' },
      },
    };
  }

  function confirm(bundleId) {
    const b = bundles.get(bundleId);
    if (!b) return error(404, 'BUNDLE_NOT_FOUND');
    if (!b.object) return error(409, 'OBJECT_NOT_FOUND');
    if (b.object.length !== b.registration.file.sizeBytes) return error(409, 'SIZE_MISMATCH');
    b.status = 'received';
    b.confirmations = (b.confirmations ?? 0) + 1;
    return { status: 200, body: { bundleId, status: 'received', sizeBytes: b.object.length } };
  }

  function route(method, path, body, raw) {
    const device = path.match(/^\/remote-support\/allied-star\/devices\/([0-9a-f]{64})\/(.+)$/);
    if (device) {
      const [, deviceId, rest] = device;
      if (method === 'POST' && rest === 'commands:claim') return { call: 'claim', deviceId, run: claim };
      if (method === 'POST' && rest === 'mqtt-credentials') {
        return {
          call: 'credentials', deviceId,
          run: () =>
            !state.mqttEnabled
              ? error(409, 'MQTT_DISABLED')
              : {
                  status: 200,
                  body: {
                    host: '127.0.0.1', port: broker?.port ?? 1, alpn: 'mqtt', clientId: `scanos-test-${deviceId}`,
                    username: USERNAME, topic: `scanos/test/${deviceId}/commands`, keepAliveSeconds: 60,
                    sessionExpirySeconds: 3600, expiresInSeconds: 86_400, renewAfterSeconds: 73_980, ...state.credentials,
                  },
                },
        };
      }
      const id = rest.match(/^commands\/([0-9a-f-]{36})$/)?.[1];
      if (method === 'PATCH' && id) {
        const first = commands.find((c) => c.commandId === id)?.status !== 'running';
        return { call: body.status === 'running' ? (first ? 'running' : 'renew') : 'result', deviceId, run: () => update(id, body) };
      }
    }
    if (method === 'POST' && path === '/telemetry/allied-star/log-bundles') return { call: 'register', run: () => register(body) };
    const bundleId = path.match(/^\/telemetry\/allied-star\/log-bundles\/([0-9a-f-]{36})$/)?.[1];
    if (method === 'PATCH' && bundleId) return { call: 'confirm', run: () => confirm(bundleId) };
    const stored = path.match(/^\/storage\/([0-9a-f-]{36})$/)?.[1];
    if (method === 'PUT' && stored) {
      return {
        call: 'put',
        run: () => {
          bundles.get(stored).object = raw;
          return { status: 200, body: '' };
        },
      };
    }
    return null;
  }

  const http = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const path = req.url.split('?')[0];
      const body = req.method === 'PUT' ? null : JSON.parse(raw.toString() || 'null');
      const match = route(req.method, path, body, raw);
      const storage = path.startsWith('/storage/');
      let out;
      if (!match || (!storage && req.headers['x-api-key'] !== API_KEY)) out = { status: 403, body: { message: 'Forbidden' } };
      else {
        calls.push({ call: match.call, at: now(), body, headers: req.headers, deviceId: match.deviceId, path });
        const next = scripted[match.call]?.shift();
        out = typeof next === 'function' ? next(match.run) : (next ?? null);
        if (out === null && state.disabled && !storage) out = error(403, 'DEVICE_DISABLED');
        out ??= match.run();
        if (match.call === 'credentials' && broker) broker.issued += 1;
      }
      if (out === 'hang') return; // no answer at all
      if (out === 'reset') {
        req.socket.destroy();
        return;
      }
      const text = typeof out.body === 'string' ? out.body : JSON.stringify(out.body);
      res.writeHead(out.status, { 'Content-Type': 'application/json', ...out.headers });
      res.end(text);
    });
  });

  const server = {
    state, commands, bundles, calls,
    url: '',
    error,
    count: (call) => calls.filter((c) => c.call === call).length,
    of: (call) => calls.filter((c) => c.call === call),
    /** Give these answers to the next requests of this kind. A function gets the real answer to call for. */
    answer: (call, ...answers) => (scripted[call] ??= []).push(...answers),
    issue({ params = {}, type = 'logs.collect', notify = true, commandId = randomUUID() } = {}) {
      const command = {
        commandId, type, params, status: 'queued', leaseId: null, leaseUntil: 0, attempt: 0, starts: 0,
        cancelRequested: false, final: null, reports: [],
      };
      commands.push(command);
      if (notify) broker?.publish({ schemaVersion: 1, messageId: randomUUID(), type: 'command.available', commandId });
      return command;
    },
    close: () => new Promise((resolve) => {
      http.closeAllConnections?.();
      http.close(resolve);
    }),
  };
  server.url = `http://127.0.0.1:${await listen(http)}`;
  return server;
}

/**
 * The broker. One topic is all there is, so a publish goes to every session; a session without a
 * connection keeps its messages until it expires.
 */
export async function startFakeBroker({ secondMs = 1000, createNetServer = createTcpServer } = {}) {
  const sessions = new Map(); // clientId -> { topic, waiting: Map, expiresAt, socket }
  const sockets = new Set();
  const log = []; // connect / subscribe / puback / disconnect / close, in order
  const now = () => performance.now() / secondMs;
  let packetId = 1;

  const broker = {
    port: 0, log, sessions, issued: 0,
    refuse: [], // reason codes for the next CONNECTs; 'close' hangs up instead, 'reset' does so rudely
    subackCode: null,
    deaf: false, // reads nothing and answers nothing, but keeps the connection open
    of: (what) => log.filter((l) => l.what === what),
    connections: () => [...sessions.values()].filter((s) => s.socket).length,
    publish(message) {
      const payload = typeof message === 'string' ? message : JSON.stringify(message);
      for (const session of sessions.values()) {
        const id = packetId++;
        session.waiting.set(id, payload);
        if (session.socket) deliver(session, id, false);
      }
    },
    /** The server ends every connection, with a DISCONNECT when a reason is given. */
    disconnectAll(reasonCode) {
      for (const session of sessions.values()) if (session.socket) drop(session, reasonCode);
    },
    close: () => new Promise((resolve) => {
      for (const s of sockets) s.destroy();
      server.close(resolve);
    }),
  };

  const send = (socket, packet) => {
    if (!socket.destroyed) socket.write(mqttPacket.generate(packet, { protocolVersion: 5 }));
  };
  const deliver = (session, id, dup) =>
    send(session.socket, { cmd: 'publish', topic: session.topic, payload: session.waiting.get(id), qos: 1, messageId: id, dup });

  function drop(session, reasonCode) {
    const { socket } = session;
    session.socket = null;
    session.expiresAt = now() + session.expiry;
    if (reasonCode !== undefined) send(socket, { cmd: 'disconnect', reasonCode });
    socket.end();
  }

  const server = createNetServer((socket) => {
    sockets.add(socket);
    const parser = mqttPacket.parser({ protocolVersion: 5 });
    let session = null;
    socket.on('data', (chunk) => !broker.deaf && parser.parse(chunk));
    socket.on('error', () => {});
    socket.on('close', () => {
      sockets.delete(socket);
      log.push({ what: 'close', at: now() });
      if (session?.socket === socket) {
        session.socket = null;
        session.expiresAt = now() + session.expiry;
      }
    });
    parser.on('packet', (p) => {
      if (p.cmd === 'connect') {
        log.push({ what: 'connect', at: now(), packet: p });
        const refusal = broker.refuse.shift();
        if (refusal === 'close' || refusal === 'reset') {
          if (refusal === 'close') socket.end();
          else socket.resetAndDestroy();
          return;
        }
        if (refusal) {
          send(socket, { cmd: 'connack', reasonCode: refusal, sessionPresent: false });
          socket.end();
          return;
        }
        const before = sessions.get(p.clientId);
        const present = Boolean(before && !p.clean && (before.socket || before.expiresAt > now()));
        if (before?.socket) drop(before, 0x8e);
        session = present ? before : { topic: null, waiting: new Map() };
        Object.assign(session, { socket, expiry: p.properties?.sessionExpiryInterval ?? 0 });
        sessions.set(p.clientId, session);
        send(socket, { cmd: 'connack', reasonCode: 0, sessionPresent: present });
        log.push({ what: 'connack', at: now(), present });
        if (session.topic) for (const id of session.waiting.keys()) deliver(session, id, true);
      } else if (p.cmd === 'subscribe') {
        log.push({ what: 'subscribe', at: now(), packet: p });
        const code = broker.subackCode ?? p.subscriptions[0].qos;
        if (code < 0x80) session.topic = p.subscriptions[0].topic;
        send(socket, { cmd: 'suback', messageId: p.messageId, granted: [code] });
      } else if (p.cmd === 'puback') {
        log.push({ what: 'puback', at: now(), messageId: p.messageId });
        session.waiting.delete(p.messageId);
      } else if (p.cmd === 'pingreq') {
        log.push({ what: 'pingreq', at: now() });
        send(socket, { cmd: 'pingresp' });
      } else if (p.cmd === 'disconnect') {
        log.push({ what: 'disconnect', at: now(), packet: p });
      }
    });
  });
  broker.port = await listen(server);
  return broker;
}

/** The files of a zip, by reading its central directory — not the writer's own view of it. */
export function readZip(zip) {
  const files = new Map();
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let at = zip.readUInt32LE(end + 16);
  for (let i = 0; i < zip.readUInt16LE(end + 10); i++) {
    const size = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const local = zip.readUInt32LE(at + 42);
    const name = zip.toString('utf8', at + 46, at + 46 + nameLength);
    const data = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    files.set(name, inflateRawSync(zip.subarray(data, data + size)));
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  return files;
}

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
