// The MQTT side of the remote-command client: connecting, being told, losing the connection and
// coming back.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createTlsServer } from 'node:tls';

import { backoffCeiling } from '../src/remote-support/mqtt-link.js';
import { createNetwork } from '../src/remote-support/network.js';
import { defaultRemoteSim } from '../src/remote-support/sim.js';
import { createTime } from '../src/remote-support/time.js';
import { startFakeBroker, USERNAME } from './helpers/fake-remote-server.js';
import { DEVICE_ID, pass, reasons, SECOND_MS, setup, until } from './helpers/remote-client.js';

const connected = (client) => () => client.snapshot().mqtt.state === 'connected';
const ended = (command) => () => ['succeeded', 'failed', 'cancelled'].includes(command.status);
// Connected, and the claim that follows every connection is done. It is a "resync", or the "poll" that
// was due before it: on a busy computer connecting can take a minute of this clock.
const afterConnecting = (client) => client.lines.find((l) => /claim \((resync|poll), mqtt connected\) -> HTTP 200/.test(l));
async function settled({ client }) {
  await until(connected(client), 'MQTT');
  await until(() => afterConnecting(client), 'the claim after the connection');
}

describe('connecting', { concurrency: 6 }, () => {
  test('sends the CONNECT of the contract, subscribes and claims', async (t) => {
    const env = await setup(t);
    await settled(env);
    const { packet } = env.broker.of('connect')[0];
    assert.equal(packet.protocolVersion, 5);
    assert.equal(packet.clean, false);
    assert.equal(packet.keepalive, 60);
    assert.equal(packet.properties.sessionExpiryInterval, 3600);
    assert.equal(packet.clientId, `scanos-test-${DEVICE_ID}`);
    assert.equal(packet.username.toString(), USERNAME, 'exactly as it was given, not encoded again');
    assert.equal(packet.password, undefined);
    assert.equal(packet.will, undefined);
    const [subscription] = env.broker.of('subscribe')[0].packet.subscriptions;
    assert.equal(subscription.topic, `scanos/test/${DEVICE_ID}/commands`);
    assert.equal(subscription.qos, 1);
    assert.equal(reasons(env.client)[0], 'startup');
  });

  test('a notification brings the command at once, whatever is in it', async (t) => {
    const env = await setup(t);
    await settled(env);
    await pass(6);
    const earlier = env.server.count('claim');
    const command = env.server.issue();
    await until(ended(command), 'the end');
    assert.equal(reasons(env.client)[earlier], 'notification', 'the claim that fetched it was not a poll');
    await until(() => env.broker.of('puback').length === 1, 'the PUBACK');
    await until(() => reasons(env.client).at(-1) === 'next', 'the next claim');
    await pass(6);
    const before = env.server.count('claim');
    env.broker.publish('not json at all');
    await until(() => env.server.count('claim') === before + 1, 'the claim for a message nobody can read');
  });

  test('twenty notifications make a few claims, and each is acknowledged', async (t) => {
    const env = await setup(t);
    await settled(env);
    const before = env.server.count('claim');
    const start = performance.now();
    for (let i = 0; i < 20; i++) {
      env.broker.publish({ type: 'command.available', messageId: String(i), commandId: 'x' });
      await pass(1);
    }
    await pass(12);
    const made = env.server.count('claim') - before;
    const most = Math.ceil((performance.now() - start) / SECOND_MS / 5) + 1;
    assert.ok(made >= 3 && made <= most, `${made} claims, at most ${most}`);
    assert.equal(env.broker.of('puback').length, 20);
  });

  test('a notification during a command waits for its end', async (t) => {
    const env = await setup(t, { sim: { slowCollectSeconds: 40 } });
    await settled(env);
    const first = env.server.issue();
    await until(() => first.status === 'running', 'the start');
    const before = env.server.count('claim');
    const second = env.server.issue();
    await pass(20);
    assert.equal(env.server.count('claim'), before, 'no claim while the journal is there');
    await until(ended(second), 'the second');
    assert.equal(first.status, 'succeeded');
    assert.equal(second.starts, 1);
  });

  test('polls slowly only after 120 s of connection', async (t) => {
    const env = await setup(t, { random: () => 0.5 });
    await settled(env);
    // There is no next claim to look at while one is under way.
    const next = () => env.client.snapshot().claims.next?.inSeconds;
    assert.ok((await until(next, 'the next poll')) <= 60);
    await until(() => env.client.snapshot().mqtt.stable, 'a stable connection');
    assert.ok((await until(next, 'the next poll')) > 700, '900 s after the last claim');
  });
});

describe('losing the connection', { concurrency: 6 }, () => {
  test('comes back to its session: no second SUBSCRIBE, and what was missed is delivered', async (t) => {
    const env = await setup(t);
    await settled(env);
    env.broker.disconnectAll();
    const command = env.server.issue();
    await until(ended(command), 'the command that was issued meanwhile');
    await until(() => env.broker.of('connack').length === 2, 'the reconnect');
    assert.deepEqual(env.broker.of('connack').map((c) => c.present), [false, true]);
    assert.equal(env.broker.of('subscribe').length, 1);
    await until(() => env.broker.of('puback').length === 1, 'the redelivery');
    assert.equal(command.starts, 1);
  });

  test('subscribes again when the session is gone, and still finds the command', async (t) => {
    const env = await setup(t, { timings: { sessionExpiry: 1 } });
    await settled(env);
    assert.equal(env.broker.of('connect')[0].packet.properties.sessionExpiryInterval, 1);
    env.client.patch({ network: 'down' });
    env.broker.disconnectAll();
    const command = env.server.issue({ notify: false });
    await pass(90);
    env.client.patch({ network: 'up' });
    await until(ended(command), 'the end');
    await until(() => env.broker.of('connack').length === 2, 'the reconnect');
    assert.equal(env.broker.of('connack')[1].present, false);
    await until(() => env.broker.of('subscribe').length === 2, 'the second SUBSCRIBE');
  });

  test('a silent connection is noticed 10 s after the ping, and polling takes over', async (t) => {
    const env = await setup(t);
    await settled(env);
    const at = performance.now();
    env.client.patch({ network: 'mqtt-down' });
    await until(() => env.client.snapshot().mqtt.error === 'ping_timeout', 'the ping timeout');
    const after = (performance.now() - at) / 20;
    assert.ok(after >= 50 && after < 88, `about 70 s, not the 90 s of MQTT.js: ${after}`);
    const command = env.server.issue({ notify: false });
    await until(ended(command), 'the end, by polling');
    assert.equal(command.status, 'succeeded');
    const claim = env.client.lines.findLast((l) => l.includes(`command ${command.commandId}`) && l.includes('claim ('));
    assert.match(claim, /claim \(poll, mqtt disconnected: (ping|tcp)_timeout\) -> /);
  });

  test('MQTT that never gets through leaves everything working', async (t) => {
    const env = await setup(t, { sim: { network: 'mqtt-down' } });
    const commands = [env.server.issue(), env.server.issue()];
    await until(() => commands.every((c) => ended(c)()), 'both');
    assert.equal(env.broker.of('connect').length, 0);
    assert.ok(commands.every((c) => c.status === 'succeeded'));
  });

  test('waits longer after each failure and starts over only after 120 s', async (t) => {
    const env = await setup(t, { random: () => 1 });
    await settled(env);
    for (let i = 1; i <= 4; i++) {
      env.broker.disconnectAll();
      await until(() => env.broker.of('connack').length === i + 1, `reconnect ${i}`);
      await until(connected(env.client), 'the subscription');
    }
    const waits = env.client.lines.filter((l) => /mqtt: attempt/.test(l)).map((l) => Number(l.match(/in ([\d.]+) s/)[1]));
    assert.deepEqual(waits, [6, 11, 21, 41]);
    await until(() => env.client.snapshot().mqtt.stable, 'a stable connection');
    assert.equal(env.client.snapshot().mqtt.attempt, 0);
  });

  test('a refused subscription is a lost connection', async (t) => {
    const env = await setup(t);
    env.broker.subackCode = 0x87;
    await until(() => env.client.lines.some((l) => l.includes('suback_0x87')), 'the refusal');
    env.broker.subackCode = null;
    await until(connected(env.client), 'the next try');
  });
});

describe('credentials', { concurrency: 6 }, () => {
  test('are replaced in time: new ones first, a clean goodbye, the same session', async (t) => {
    const env = await setup(t, { timings: { renewAfter: 40 } });
    await settled(env);
    await until(() => env.broker.of('connack').length === 3, 'two renewals');
    const goodbyes = env.broker.of('disconnect');
    assert.equal(goodbyes[0].packet.reasonCode, 0);
    assert.equal(goodbyes[0].packet.properties?.sessionExpiryInterval, undefined);
    assert.deepEqual(env.broker.of('connack').map((c) => c.present), [false, true, true]);
    assert.equal(env.broker.of('subscribe').length, 1);
    assert.equal(env.server.count('credentials'), 3);
    assert.ok(!env.client.lines.some((l) => l.includes('disconnected,')), 'a renewal is not a lost connection');
    const command = env.server.issue();
    await until(ended(command), 'a command across renewals');
    assert.equal(command.status, 'succeeded');
  });

  test('that cannot be renewed leave the old connection alone', async (t) => {
    const env = await setup(t, { timings: { renewAfter: 20, credentialsRetry: 40 } });
    await settled(env);
    env.server.answer('credentials', { status: 503, body: {} });
    await until(() => env.server.count('credentials') === 2, 'the failed renewal');
    await pass(20);
    assert.equal(env.broker.of('connect').length, 1);
    assert.equal(env.client.snapshot().mqtt.state, 'connected');
    await until(() => env.broker.of('connect').length === 2, 'the renewal after the wait');
  });

  test('that expired are fetched again before the reconnect; valid ones are used again', async (t) => {
    const env = await setup(t);
    await settled(env);
    env.broker.disconnectAll();
    await until(() => env.broker.of('connack').length === 2, 'the reconnect');
    assert.equal(env.server.count('credentials'), 1, 'still valid');

    const other = await setup(t, { server: {} });
    other.server.state.credentials = { expiresInSeconds: 30, renewAfterSeconds: 1e5 };
    await settled(other);
    await pass(31);
    other.broker.disconnectAll();
    await until(() => other.broker.of('connack').length === 2, 'the reconnect');
    assert.equal(other.server.count('credentials'), 2);
  });

  test('that are refused twice are left alone for 15 min, while polling goes on', async (t) => {
    const env = await setup(t, { timings: { credentialsCooldown: 200 }, random: () => 0 });
    env.broker.refuse.push(0x87, 'close');
    await until(() => env.broker.of('connect').length === 2, 'the second refusal');
    assert.equal(env.server.count('credentials'), 2, 'new credentials for the second try');
    const claims = env.server.count('claim');
    await until(() => env.broker.of('connect').length === 3, 'the try after the pause');
    const [, second, third] = env.broker.of('connect');
    assert.ok(third.at - second.at >= 200, `${third.at - second.at}`);
    assert.ok(env.server.count('claim') - claims >= 2, 'polling went on');
    const errors = env.client.lines.filter((l) => l.includes('no connection')).map((l) => l.split(', ').at(-1));
    assert.deepEqual(errors, ['connack_0x87', 'no_connack']);
    await until(connected(env.client), 'the end of it');
  });

  test('that were refused twice do not slow down a later, ordinary reconnect', async (t) => {
    const env = await setup(t, { timings: { credentialsCooldown: 100 }, random: () => 0 });
    env.broker.refuse.push(0x87, 0x87);
    await until(connected(env.client), 'the connection after the pause');
    env.broker.disconnectAll();
    await until(() => env.broker.of('connect').length === 4, 'the reconnect');
    const lost = env.broker.of('close').at(-1).at;
    assert.ok(env.broker.of('connect')[3].at - lost < 80, 'the usual wait, not the pause');
  });

  test('are thrown away when the server resets the connection instead of answering', async (t) => {
    const env = await setup(t, { random: () => 0 });
    env.broker.refuse.push('reset');
    await until(connected(env.client), 'MQTT');
    assert.equal(env.server.count('credentials'), 2);
  });
});

describe('the pace of the polls', { concurrency: 6 }, () => {
  test('a command that comes with the end of MQTT runs once, with no claim meanwhile', async (t) => {
    const env = await setup(t, { sim: { slowCollectSeconds: 150 } });
    await settled(env);
    env.server.state.mqttEnabled = false;
    const command = env.server.issue();
    await until(() => command.status === 'running', 'the start');
    assert.equal(env.client.snapshot().mqtt.state, 'disabled');
    await until(ended(command), 'the end');
    assert.equal(command.starts, 1);
    const [from, to] = [env.server.of('running')[0].at, env.server.of('result')[0].at];
    assert.deepEqual(env.server.of('claim').filter((c) => c.at > from && c.at < to), [], 'no claim while the journal is there');
  });

  test('is the quick one again when the connection does not survive the new credentials', async (t) => {
    const env = await setup(t, { timings: { renewAfter: 130 } });
    await settled(env);
    let command;
    env.server.answer('credentials', (run) => {
      env.client.patch({ network: 'mqtt-down' });
      command = env.server.issue();
      return run();
    });
    await until(() => command, 'the renewal');
    const before = env.server.count('claim');
    await until(ended(command), 'the command');
    assert.equal(reasons(env.client)[before], 'poll');
  });
});

describe('being told to stay away', { concurrency: 6 }, () => {
  test('0x8E: the client stops connecting for an hour and polls', async (t) => {
    const env = await setup(t, { timings: { conflictRetry: 150 } });
    await settled(env);
    const second = await env.start({ stateDir: join(env.root, 'second') });
    await until(connected(second), 'the second one');
    await until(() => env.client.snapshot().mqtt.state === 'conflict', 'the conflict');
    const connects = env.broker.of('connect').length;
    const commands = [env.server.issue(), env.server.issue(), env.server.issue()];
    await until(() => commands.every((c) => ended(c)()), 'all three');
    for (const c of commands) assert.equal(c.starts, 1);
    assert.equal(env.broker.of('connect').length, connects, 'the two do not throw each other out');
    await until(() => env.client.lines.some((l) => /claim \(\w+, mqtt conflict/.test(l)), 'a claim meanwhile');
    await second.stop();
    await until(connected(env.client), 'the try after the hour');
  });

  test('mqttEnabled goes off and on again', async (t) => {
    const env = await setup(t);
    await settled(env);
    env.server.state.mqttEnabled = false;
    await until(() => env.client.snapshot().mqtt.state === 'disabled', 'the switch-off');
    await until(() => env.broker.connections() === 0, 'the end of the connection');
    const command = env.server.issue();
    await until(ended(command), 'a command by polling');
    assert.ok(env.client.lines.some((l) => l.includes(`-> HTTP 200, command ${command.commandId}`) && l.includes('claim (poll, mqtt disabled)')));
    env.server.state.mqttEnabled = true;
    await until(connected(env.client), 'the switch-on');
  });

  test('409 MQTT_DISABLED means the same', async (t) => {
    const env = await setup(t, { timings: { claimMinInterval: 5 } });
    env.server.answer('credentials', env.server.error(409, 'MQTT_DISABLED'));
    await until(() => env.client.snapshot().mqtt.state === 'disabled', 'the switch-off');
    await until(connected(env.client), 'the next claim that allows MQTT');
  });
});

describe('the connection itself', () => {
  test('after sleep the old connection counts for nothing', async (t) => {
    const env = await setup(t, { timings: { watchEvery: 25 } });
    await settled(env);
    // The process stands still, as it does in sleep; the socket survives it. (Not in a concurrent
    // group: this stops the clock of every test in this file.)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100 * 20);
    await until(() => env.client.lines.some((l) => l.includes('resumed_from_sleep')), 'the wake-up');
    await until(() => env.broker.of('connack').length === 2, 'the reconnect');
    await until(connected(env.client), 'MQTT');
  });

  test('the wait before the n-th try has the contract\'s ceiling', () => {
    assert.deepEqual([0, 1, 2, 3, 4, 5, 50].map((n) => 1 + backoffCeiling(n, 5)), [6, 11, 21, 41, 81, 121, 121]);
    assert.equal(1 + backoffCeiling(9, 600), 601, 'a wider spread raises it');
  });

  // Needs a certificate, and Node cannot make one; every CI image and macOS has openssl.
  let openssl = true;
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
  } catch {
    openssl = false;
  }

  test('that is still being made is given up when it is no longer wanted', async () => {
    const network = createNetwork({ time: createTime(), sim: defaultRemoteSim(), log: () => {} });
    for (const mode of ['mqtt-down', 'up']) {
      network.set(mode);
      const stop = new AbortController();
      const connecting = network.connect({ host: '192.0.2.1', port: 443 }, 15, stop.signal); // answers nobody
      const start = performance.now();
      stop.abort(new Error('not wanted'));
      await assert.rejects(connecting, /not wanted/);
      assert.ok(performance.now() - start < 1000, mode);
    }
    network.close();
  });

  test('is TLS with SNI and ALPN, and a certificate nobody vouches for is refused', { skip: !openssl && 'no openssl' }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'remote-tls-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const [key, cert] = [join(dir, 'key.pem'), join(dir, 'cert.pem')];
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=localhost',
      '-addext', 'subjectAltName=DNS:localhost', '-keyout', key, '-out', cert], { stdio: 'ignore' });

    const seen = [];
    const broker = await startFakeBroker({
      createNetServer: (onSocket) =>
        createTlsServer({ key: readFileSync(key), cert: readFileSync(cert), ALPNProtocols: ['mqtt'] }, (socket) => {
          seen.push({ sni: socket.servername, alpn: socket.alpnProtocol, version: socket.getProtocol() });
          onSocket(socket);
        }),
    });
    t.after(() => broker.close());
    const time = createTime();
    const address = { host: 'localhost', port: broker.port, alpn: 'mqtt' };
    const { openTlsSocket } = await import('../src/remote-support/network.js');

    const strict = createNetwork({ time, sim: defaultRemoteSim(), log: () => {} });
    await assert.rejects(strict.connect(address, 5), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });

    const trusting = createNetwork({
      time, sim: defaultRemoteSim(), log: () => {},
      openSocket: (a) => openTlsSocket(a, { ca: readFileSync(cert) }),
    });
    const socket = await trusting.connect(address, 5);
    await until(() => seen.length === 1, 'the handshake');
    assert.equal(seen[0].sni, 'localhost');
    assert.equal(seen[0].alpn, 'mqtt');
    assert.match(seen[0].version, /^TLSv1\.[23]$/);
    socket.destroy();
  });
});
