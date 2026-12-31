// The remote-command client against a fake SprintRay: claims, leases, retries and reports. The
// connection rules are in remote-mqtt.test.js, restarts after a real kill in remote-recovery.test.js.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import { parseRetryAfter } from '../src/remote-support/api.js';
import { createClaims, mergeSchedule } from '../src/remote-support/claims.js';
import { createTime, DEFAULT_TIMINGS, failureDelay, parseTimings } from '../src/remote-support/time.js';
import { API_KEY, USERNAME, readZip } from './helpers/fake-remote-server.js';
import { DEVICE_ID, pass, reasons, SECOND_MS, setup, until } from './helpers/remote-client.js';

const ended = (command) => () => ['succeeded', 'failed', 'cancelled'].includes(command.status);
const gaps = (calls) => calls.slice(1).map((c, i) => c.at - calls[i].at);

describe('one command, start to finish', { concurrency: 6 }, () => {
  test('is claimed, confirmed, collected, uploaded and reported, in that order', async (t) => {
    const { server, client, journal, leftovers } = await setup(t, { mqtt: false });
    await until(() => server.count('claim') === 1, 'the startup claim');
    const command = server.issue({ params: { includeDumps: true, maxAgeDays: 7 } });
    await until(ended(command), 'the command to end');

    assert.equal(command.status, 'succeeded');
    // On a busy computer this may take a minute of this fast clock, and then there is a renewal in it.
    const order = server.calls.map((c) => c.call).filter((c) => c !== 'renew');
    assert.deepEqual(order.slice(order.indexOf('running')).slice(0, 4), ['running', 'link', 'put', 'result']);
    for (const c of server.calls.filter((x) => x.deviceId)) assert.equal(c.deviceId, DEVICE_ID);

    for (const c of server.of('claim')) assert.deepEqual(c.body, { appVersion: '1.0.46.0' });
    assert.deepEqual(Object.keys(server.of('link')[0].body), ['fileName']);
    assert.match(server.of('link')[0].body.fileName, /^Support_\d{14}_CFAA0002\.zip$/);

    const { object } = server.bundleOf(command);
    const files = readZip(object);
    for (const name of ['ScanPro.log', 'ScanPro.1.log', 'ScanPro.2.log', 'Scan3D.log', 'install.log', 'SprintRayScanService.log', 'fw_msgs', 'calibrationPara.txt']) {
      assert.ok(files.has(name), `${name} is in the bundle`);
    }
    assert.ok(!files.has('ScanPro.3.log'), 'a rotated log older than maxAgeDays stays out');
    assert.ok(!files.has('fw_msgs.0'), 'only the current firmware log');
    assert.equal([...files.keys()].filter((n) => n.endsWith('.dmp')).length, 3, 'the three latest dumps');
    assert.ok(![...files.keys()].some((n) => /\.(evtx|ply|stl|png|mp4)$|journal|token/.test(n)), 'nothing forbidden');
    assert.ok(!files.has('manifest.json'));

    // What the zip does not hold is said in the service log, in one line that is in the zip itself.
    const notes = files.get('SprintRayScanService.log').toString().split('\n').filter((l) => l.includes('time zone'));
    assert.equal(notes.length, 1);
    assert.match(notes[0], /logs\.collect: time zone UTC[+-]\d\d:\d\d \(.+\); skipped: webcc\.log NOT_FOUND$/);

    assert.deepEqual(command.reports, [{ leaseId: command.leaseId, status: 'succeeded', result: { logBundleId: [...server.bundles.keys()][0] } }]);

    // The storage gets the content type and no key; and once it is over nothing is left behind.
    const put = server.of('put')[0].headers;
    assert.equal(put['x-api-key'], undefined);
    assert.equal(put['content-type'], 'application/zip');
    assert.equal(Number(put['content-length']), object.length);
    assert.equal(put['transfer-encoding'], undefined);
    await until(() => reasons(client).includes('next'), 'the claim after the command');
    assert.equal(journal(), null);
    assert.deepEqual(leftovers(), []);
    assert.equal(client.snapshot().command, null);
  });

  test('puts no secret in its log, on the wire of the storage or in the bundle', async (t) => {
    const { server, client } = await setup(t);
    await until(() => client.snapshot().mqtt.state === 'connected', 'MQTT');
    const command = server.issue();
    await until(ended(command), 'the command to end');
    const zip = Buffer.concat([...readZip(server.bundleOf(command).object).values()]).toString('latin1');
    for (const text of [client.lines.join('\n'), readFileSync(client.log.file, 'utf8'), zip]) {
      for (const secret of [API_KEY, USERNAME, 'signature-do-not-log', 'token-do-not-log']) {
        assert.ok(!text.includes(secret), `"${secret}" is nowhere`);
      }
    }
    // Even if a line did carry one.
    client.log(`x ${API_KEY} ${USERNAME} https://storage.example/a.zip?X-Amz-Signature=abc`);
    assert.match(client.lines.at(-1), /x \*\*\* \*\*\* https:\/\/storage\.example\/a\.zip$/);
  });

  test('keeps a journal of every phase', async (t) => {
    const { server, client } = await setup(t, { mqtt: false });
    const command = server.issue();
    await until(ended(command), 'the command to end');
    await until(() => client.lines.some((l) => l.includes('-> empty')), 'the journal to be cleared');
    const phases = client.lines.filter((l) => l.includes('journal:')).map((l) => l.match(/-> (\w+)/)[1]);
    assert.deepEqual(phases, ['claimed', 'running', 'uploaded', 'reporting', 'empty']);
  });

  test('refuses parameters outside the contract, without trying again', async (t) => {
    const { server } = await setup(t, { mqtt: false });
    const bad = [{ maxAgeDays: 31 }, { maxAgeDays: 1.5 }, { includeDumps: 'yes' }].map((params) => server.issue({ params }));
    await until(() => bad.every((c) => ended(c)()), 'all three to end');
    for (const c of bad) {
      const { retryable, errorCode } = c.reports[0];
      assert.deepEqual({ retryable, errorCode }, { retryable: false, errorCode: 'E_INVALID_PARAMS' });
    }
    assert.equal(server.count('link'), 0);
  });

  test('reports a type it does not know as failed, and goes on with the next command', async (t) => {
    const { server, leftovers } = await setup(t, { mqtt: false });
    const unknown = ['logs.delete', 'constructor'].map((type) => server.issue({ type }));
    const known = server.issue();
    await until(ended(known), 'the command it does know');
    assert.equal(known.status, 'succeeded');
    for (const c of unknown) {
      assert.deepEqual(c.reports, [
        { leaseId: c.leaseId, status: 'failed', retryable: false, errorCode: 'E_INVALID_PARAMS', errorMessage: `this version cannot run ${c.type}` },
      ]);
    }
    assert.equal(server.count('link'), 1, 'nothing was uploaded for the others');
    await until(() => leftovers().length === 0, 'the temporary files to be removed');
  });

  test('says in the log, not in the request, why it claims and how MQTT is doing', async (t) => {
    const { server, client } = await setup(t, { sim: { network: 'mqtt-down' } });
    await until(() => client.lines.some((l) => /claim \(poll, mqtt disconnected: tcp_timeout\) -> HTTP 200/.test(l)), 'a poll without MQTT');
    assert.ok(client.lines.some((l) => l.includes('claim (startup, mqtt disconnected) -> HTTP 200, command null')));
    client.patch({ network: 'up' });
    await until(() => client.lines.some((l) => /claim \((resync|poll), mqtt connected\)/.test(l)), 'the claim after the connection');
    for (const c of server.of('claim')) assert.deepEqual(c.body, { appVersion: '1.0.46.0' });
  });

  test('says what it skipped: no scanner, a busy scanner, no logs at all', async (t) => {
    const { server, client } = await setup(t, { mqtt: false, sim: { scanner: 'none' } });
    const note = (command) => readZip(server.bundleOf(command).object).get('SprintRayScanService.log').toString().split('\n').findLast((l) => l.includes('time zone'));
    const none = server.issue();
    await until(ended(none), 'the first');
    assert.match(note(none), /; skipped: webcc\.log NOT_FOUND, fw_msgs SCANNER_NOT_CONNECTED$/);
    assert.match(server.bundleOf(none).fileName, /^Support_\d{14}_NOSERIAL\.zip$/);

    client.patch({ scanner: 'busy' });
    const busy = server.issue();
    await until(ended(busy), 'the second');
    assert.match(note(busy), /, fw_msgs SCANNER_BUSY$/);

    client.patch({ noLogs: true });
    const empty = server.issue();
    await until(ended(empty), 'the third');
    assert.equal(empty.reports[0].errorCode, 'E_NO_LOGS_FOUND');
    assert.equal(empty.reports[0].retryable, false);
  });

  test('waits for a scan that is being uploaded', async (t) => {
    const { server, client } = await setup(t, { mqtt: false, sim: { scanUploading: true } });
    const command = server.issue();
    await until(() => command.status === 'running', 'the start');
    await until(() => server.count('renew') >= 1, 'the renewal of the lease meanwhile');
    assert.equal(server.count('link'), 0);
    client.patch({ scanUploading: false });
    await until(ended(command), 'the end');
    assert.equal(command.status, 'succeeded');
  });
});

describe('the lease', { concurrency: 6 }, () => {
  test('a start that is not confirmed within 60 s is given up and claimed again', async (t) => {
    const { server, client } = await setup(t, { mqtt: false });
    const command = server.issue();
    server.answer('running', ...Array(20).fill((run) => (command.attempt === 1 ? { status: 503, body: {} } : run())));
    await until(() => client.lines.some((l) => l.includes('given up')), 'giving up');
    const tries = server.of('running');
    assert.ok(tries.length >= 5 && tries.length <= 13, `${tries.length} tries, 5 s apart, in 60 s`);
    assert.equal(server.count('link'), 0, 'nothing is collected before the server says yes');
    await until(ended(command), 'the second try');
    assert.equal(command.status, 'succeeded');
    assert.equal(command.attempt, 2);
  });

  test('is renewed every 60 s, and a failing renewal does not stop the work', async (t) => {
    const { server } = await setup(t, { mqtt: false, sim: { slowCollectSeconds: 150 } });
    server.answer('renew', 'reset', { status: 500, body: {} });
    const command = server.issue();
    await until(ended(command), 'the end');
    assert.equal(command.status, 'succeeded');
    const renewals = server.of('renew');
    assert.ok(renewals[0].at - server.of('running')[0].at >= 50, 'the first after 60 s, less what the arrival varies');
    const [a, b] = gaps(renewals);
    assert.ok(a >= 14 && a < 55 && b >= 14 && b < 55, `after a failure every 15 s: ${a}, ${b}`);
  });

  test('LEASE_LOST stops the work, reports nothing and claims again', async (t) => {
    const { server, client, journal, leftovers } = await setup(t, { mqtt: false, sim: { slowCollectSeconds: 100 } });
    server.answer('renew', () => {
      command.status = 'succeeded'; // somebody else's now
      return server.error(409, 'LEASE_LOST');
    });
    const command = server.issue();
    await until(() => reasons(client).includes('next'), 'the next claim');
    assert.equal(server.count('result'), 0);
    assert.equal(server.count('link'), 0);
    assert.equal(journal(), null);
    assert.deepEqual(leftovers(), []);
  });

  test('a cancelled command stops within a renewal, cleans up and says so', async (t) => {
    const { server, leftovers } = await setup(t, { mqtt: false, sim: { slowCollectSeconds: 1000 } });
    const command = server.issue();
    await until(() => command.status === 'running', 'the start');
    command.cancelRequested = true;
    const at = performance.now();
    await until(ended(command), 'the end');
    assert.ok((performance.now() - at) / 20 < 110, 'about 60 s');
    assert.deepEqual(command.reports, [{ leaseId: command.leaseId, status: 'cancelled' }]);
    assert.deepEqual(leftovers(), []);
  });

  test('an execution that takes too long is stopped with E_TIMEOUT', async (t) => {
    const { server } = await setup(t, { mqtt: false, sim: { slowCollectSeconds: 1000 }, timings: { maxRun: 80 } });
    const command = server.issue();
    await until(ended(command), 'the end');
    assert.equal(command.reports[0].errorCode, 'E_TIMEOUT');
    assert.equal(command.reports[0].retryable, true);
  });
});

describe('the final report', { concurrency: 6 }, () => {
  test('is repeated word for word until it gets through', async (t) => {
    const { server } = await setup(t, { mqtt: false, random: () => 0 });
    server.answer('result', 'reset', { status: 502, body: 'bad gateway' });
    const command = server.issue();
    await until(ended(command), 'the end');
    const reports = server.of('result');
    assert.equal(reports.length, 3);
    for (const r of reports) assert.deepEqual(r.body, reports[0].body);
    const [first, second] = gaps(reports);
    assert.ok(first >= 4.9 && first < 28, `5 to 10 s: ${first}`);
    assert.ok(second >= 29 && second < 58, `then a minute, times 0.5 at the least: ${second}`);
    const claimsMeanwhile = server.of('claim').filter((c) => c.at > reports[0].at && c.at < reports[2].at);
    assert.equal(claimsMeanwhile.length, 0, 'no claim while the journal is there');
    assert.equal(command.starts, 1);
  });

  test('whose answer was lost is sent again and changes nothing', async (t) => {
    const { server } = await setup(t, { mqtt: false, sim: { loseResponse: 'result' } });
    const command = server.issue();
    await until(() => server.count('result') === 2, 'the second report');
    assert.equal(command.status, 'succeeded');
    assert.equal(command.reports.length, 1);
    assert.equal(command.starts, 1);
  });

  test('RESULT_NOT_VERIFIED uploads once more, from a new link, and reports the new bundle', async (t) => {
    const { server, journal } = await setup(t, { mqtt: false });
    let kept;
    server.answer('result', server.error(409, 'RESULT_NOT_VERIFIED'), () => {
      kept = journal();
      return 'reset';
    });
    const command = server.issue();
    await until(ended(command), 'the end');
    assert.equal(command.status, 'succeeded');
    assert.equal(server.count('link'), 2);
    assert.equal(server.count('put'), 2);
    const [first, second] = server.bundles.keys();
    assert.deepEqual(server.of('result').map((c) => c.body.result.logBundleId), [first, second, second]);
    assert.deepEqual(kept.finalRequest, server.of('result')[1].body, 'a restart would send the new one as well');
    assert.equal(server.bundles.get(first).fileName, server.bundles.get(second).fileName);
  });

  test('RESULT_NOT_VERIFIED after a restart finds the zip where it was', async (t) => {
    const { server, client, journal, start } = await setup(t, { mqtt: false });
    server.answer('result', 'hang');
    const command = server.issue();
    await until(() => server.count('result') === 1, 'the report');
    await client.stop();
    assert.equal(journal().phase, 'reporting');
    server.answer('result', server.error(409, 'RESULT_NOT_VERIFIED'));
    await start();
    await until(ended(command), 'the end');
    assert.equal(command.reports[0].result.logBundleId, [...server.bundles.keys()][1]);
    assert.equal(command.starts, 1, 'nothing was collected again');
  });

  test('RESULT_NOT_VERIFIED twice is E_UPLOAD_FAILED', async (t) => {
    const { server } = await setup(t, { mqtt: false });
    const refusal = server.error(409, 'RESULT_NOT_VERIFIED');
    server.answer('result', refusal, refusal);
    const command = server.issue();
    await until(ended(command), 'the end');
    assert.equal(command.reports[0].errorCode, 'E_UPLOAD_FAILED');
    assert.equal(command.reports[0].retryable, true);
    assert.equal(server.count('put'), 2);
  });

  test('COMMAND_NOT_RUNNING asks once and then goes by the answer', async (t) => {
    const { server, journal } = await setup(t, { mqtt: false });
    server.answer('result', server.error(409, 'COMMAND_NOT_RUNNING'));
    const first = server.issue();
    await until(ended(first), 'the first');
    assert.equal(first.status, 'succeeded');

    server.answer('result', () => {
      second.status = 'expired';
      second.leaseId = 'gone';
      return server.error(409, 'COMMAND_NOT_RUNNING');
    });
    const before = server.count('claim');
    const second = server.issue();
    await until(() => second.status === 'expired' && server.count('claim') > before + 1, 'the claim after it');
    assert.equal(journal(), null);
  });
});

describe('the upload', { concurrency: 6 }, () => {
  const refused = { status: 403, body: '<Error><Code>AccessDenied</Code><Message>Request has expired</Message></Error>' };

  test('gets a new link once when the storage refuses the first', async (t) => {
    const { server } = await setup(t, { mqtt: false });
    server.answer('put', refused);
    const command = server.issue();
    await until(ended(command), 'the end');
    assert.equal(command.status, 'succeeded');
    const order = server.calls.map((c) => c.call).filter((c) => ['link', 'put'].includes(c));
    assert.deepEqual(order, ['link', 'put', 'link', 'put']);
    assert.equal(command.reports[0].result.logBundleId, [...server.bundles.keys()][1], 'the bundle of the second link');

    server.answer('put', refused, refused);
    const twice = server.issue();
    await until(ended(twice), 'the end of the second');
    assert.equal(twice.reports[0].errorCode, 'E_UPLOAD_FAILED');
    assert.equal(server.count('link'), 4, 'no third link');
  });

  test('gives up after five tries of a step, 2 s apart', async (t) => {
    const { server } = await setup(t, { mqtt: false });
    for (const call of ['link', 'put']) {
      const before = server.count(call);
      server.answer(call, 'reset', ...Array(4).fill({ status: 500, body: '' }));
      const command = server.issue();
      await until(ended(command), `the end after five of ${call}`);
      assert.equal(command.reports[0].errorCode, 'E_UPLOAD_FAILED');
      assert.equal(command.reports[0].retryable, true);
      const tries = server.of(call).slice(before);
      assert.equal(tries.length, 5);
      for (const gap of gaps(tries)) assert.ok(gap >= 1.9 && gap < 25, `2 s apart: ${gap}`);
    }
  });

  test('ends at once when the link is refused, or the file for another reason than the link', async (t) => {
    const { server } = await setup(t, { mqtt: false });
    for (const [call, answer] of [['link', server.error(400, 'SCHEMA_INVALID')], ['link', { status: 200, body: {} }], ['put', { status: 400, body: 'EntityTooLarge' }]]) {
      const before = server.count(call);
      server.answer(call, answer);
      const command = server.issue();
      await until(ended(command), `the end after ${call} ${answer.status}`);
      assert.equal(command.reports[0].errorCode, 'E_UPLOAD_FAILED');
      assert.equal(server.count(call), before + 1);
    }
  });
});

describe('when to claim', { concurrency: 6 }, () => {
  test('polls at the fallback pace without MQTT', async (t) => {
    const { server, client } = await setup(t, { mqtt: false });
    await until(() => reasons(client).length === 4, 'three polls');
    assert.deepEqual(reasons(client), ['startup', 'poll', 'poll', 'poll']);
    for (const gap of gaps(server.of('claim'))) assert.ok(gap >= 53 && gap < 115, `60 s, times 0.9 to 1.1: ${gap}`);
    assert.ok(client.lines.some((l) => l.includes('claim (poll, mqtt disabled) -> HTTP 200')));
  });

  test('backs off after failures and is back to normal after one success', async (t) => {
    const { server } = await setup(t, { mqtt: false, random: () => 0.5 });
    await until(() => server.count('claim') === 1, 'the startup claim');
    server.answer('claim', 'reset', { status: 503, body: {} }, server.error(400, 'SCHEMA_INVALID'));
    await until(() => server.count('claim') === 6, 'recovery', 12_000);
    const [, one, two, three, back] = gaps(server.of('claim'));
    assert.ok(one >= 7 && one < 50, `5 to 10 s: ${one}`);
    assert.ok(two >= 59 && two < 115, `1 min: ${two}`);
    assert.ok(three >= 119 && three < 230, `2 min: ${three}`);
    assert.ok(back >= 59 && back < 115, `the normal pace: ${back}`);
  });

  test('a 429 holds every claim back, notifications included', async (t) => {
    const { server, broker, client } = await setup(t);
    await until(() => client.snapshot().mqtt.state === 'connected' && server.count('claim') >= 2, 'MQTT and the resync');
    const before = server.count('claim');
    server.answer('claim', { status: 429, body: { message: 'Too Many Requests' }, headers: { 'Retry-After': '40' } });
    broker.publish('anything');
    await until(() => server.count('claim') === before + 1, 'the refused claim');
    for (let i = 0; i < 5; i++) {
      broker.publish('anything');
      await pass(5);
    }
    assert.equal(server.count('claim'), before + 1);
    await until(() => server.count('claim') === before + 2, 'the claim after the wait');
    assert.ok(gaps(server.of('claim')).at(-1) >= 39);
  });

  test('a 403 of the gateway is tried again after the long wait only', async (t) => {
    const { server, client } = await setup(t, { mqtt: false, timings: { gatewayRetry: 200 } });
    await until(() => server.count('claim') === 1, 'the startup claim');
    server.answer('claim', { status: 403, body: { message: 'Missing Authentication Token' } });
    await until(() => client.lines.some((l) => l.includes('does not know the route')), 'the refusal');
    await until(() => server.count('claim') === 3, 'the next try');
    assert.ok(gaps(server.of('claim')).at(-1) >= 199);
  });

  test('DEVICE_DISABLED stops everything; a later claim brings it back', async (t) => {
    const { server, broker, client, journal } = await setup(t, { sim: { slowCollectSeconds: 1000 }, timings: { disabledRetry: 300 } });
    await until(() => client.snapshot().mqtt.state === 'connected', 'MQTT');
    const command = server.issue();
    await until(() => command.status === 'running', 'the start');
    server.state.disabled = true;
    await until(() => client.snapshot().claims.dormant && !client.snapshot().command, 'the switch-off');
    await until(() => broker.connections() === 0, 'the end of the connection');
    assert.equal(journal(), null);
    const quiet = server.calls.length;
    await pass(120);
    assert.equal(server.calls.length, quiet, 'no call at all');

    server.state.disabled = false;
    command.status = 'cancelled';
    await until(() => client.snapshot().mqtt.state === 'connected', 'the reconnect');
    assert.equal(client.snapshot().claims.dormant, false);
  });

  test('a command id that is not an id is never used', async (t) => {
    const { server, client, leftovers } = await setup(t, { mqtt: false });
    server.answer('claim', { status: 200, body: { command: { id: '../../x', leaseId: 'y', type: 'logs.collect' } } });
    await until(() => client.lines.some((l) => l.includes('unusable')), 'the refusal');
    assert.equal(server.count('running'), 0);
    assert.deepEqual(leftovers(), []);
  });
});

describe('going down', { concurrency: 6 }, () => {
  test('hands a running command back before it stops', async (t) => {
    const { server, client, journal, leftovers } = await setup(t, { mqtt: false, sim: { slowCollectSeconds: 1000 } });
    const command = server.issue();
    await until(() => command.status === 'running', 'the start');
    await client.stop();
    assert.equal(command.reports[0].errorCode, 'E_INTERRUPTED');
    assert.equal(command.status, 'queued');
    assert.equal(journal(), null);
    assert.deepEqual(leftovers(), []);
  });

  test('leaves it to the next start when the server does not answer in 3 s', async (t) => {
    const { server, client, journal, start } = await setup(t, { mqtt: false, sim: { slowCollectSeconds: 1000 } });
    const command = server.issue();
    // The client has heard it too, not only the server said it.
    await until(() => journal()?.phase === 'running', 'the start');
    server.answer('result', 'hang');
    const at = performance.now();
    await client.stop();
    assert.ok((performance.now() - at) / 20 < 40, 'the grace period, not the 50 s a request may take here');
    assert.equal(journal().phase, 'running');

    await start({ sim: { slowCollectSeconds: 0 } });
    await until(ended(command), 'the end');
    assert.deepEqual(command.reports.map((r) => r.errorCode ?? r.status), ['E_INTERRUPTED', 'succeeded']);
  });

  test('temporary files that cannot be removed do not stop the next command', { skip: (process.platform === 'win32' || process.getuid?.() === 0) && 'needs file permissions' }, async (t) => {
    const { server, client, root, journal } = await setup(t, { mqtt: false, sim: { slowCollectSeconds: 100 } });
    const command = server.issue();
    await until(() => journal()?.phase === 'running' && existsSync(journal().workDir), 'the work folder');
    const locked = join(root, basename(journal().workDir), 'locked');
    mkdirSync(locked);
    writeFileSync(join(locked, 'file'), '');
    chmodSync(locked, 0o500);
    try {
      command.cancelRequested = true;
      await until(() => command.status === 'cancelled', 'the report');
      await until(() => reasons(client).at(-1) === 'next', 'the next claim');
      assert.equal(journal(), null);
    } finally {
      chmodSync(locked, 0o700);
    }
  });

  test('a journal that cannot be read is deleted, and work goes on', async (t) => {
    const { server, client, journalFile, start } = await setup(t, { mqtt: false });
    await client.stop();
    for (const text of ['{"commandId": "3d9a', '{}', 'null', '{"commandId":"a","leaseId":"b","phase":"unknown"}']) {
      writeFileSync(journalFile, text);
      const next = await start();
      const command = server.issue();
      await until(ended(command), 'the end');
      assert.equal(command.status, 'succeeded');
      await until(() => !existsSync(journalFile), 'the journal to be cleared');
      await next.stop();
    }
  });
});

describe('the small rules', () => {
  test('a schedule is kept inside its ranges, and what is missing stays', () => {
    const base = { mqttEnabled: true, nextPollAfterSeconds: 60, fallbackPollSeconds: 60, spreadSeconds: 5 };
    assert.deepEqual(mergeSchedule(base, { mqttEnabled: false, nextPollAfterSeconds: 1, fallbackPollSeconds: 1, spreadSeconds: 0 }), {
      mqttEnabled: false, nextPollAfterSeconds: 5, fallbackPollSeconds: 30, spreadSeconds: 1,
    });
    assert.deepEqual(mergeSchedule(base, { nextPollAfterSeconds: 1e9, fallbackPollSeconds: 1e9, spreadSeconds: 1e9 }), {
      mqttEnabled: true, nextPollAfterSeconds: 3600, fallbackPollSeconds: 3600, spreadSeconds: 600,
    });
    assert.deepEqual(mergeSchedule(base, { nextPollAfterSeconds: 'soon' }), base);
    assert.deepEqual(mergeSchedule(base, undefined), base);
  });

  // The claim planner alone. The time of a claim is taken here and not at the server: the way there
  // adds to a gap or takes from it.
  function planner(t, { stable = () => true, answer, ...over } = {}) {
    const time = createTime({ secondMs: SECOND_MS, random: over.random });
    const made = [];
    const claims = createClaims({
      time, timings: DEFAULT_TIMINGS, isMqttStable: stable, describeMqtt: () => 'connected', onSettled: () => {}, onDeviceDisabled: () => {},
      onCommand: () => assert.fail('there is no command'),
      log: (line) => Object.assign(made.at(-1), { trigger: line.match(/^claim \((\w+), mqtt/)[1] }),
      claim: async () => {
        made.push({ at: time.now() });
        return answer ?? { kind: 'ok', body: { command: null, schedule: { nextPollAfterSeconds: 900 } } };
      },
    });
    t.after(() => claims.stop());
    claims.start();
    return { claims, made, time };
  }

  test('two claims are never closer than 5 s, however often there is a reason', async (t) => {
    const { claims, made } = planner(t);
    for (let i = 0; i < 30; i++) {
      claims.want('notification');
      await pass(1);
    }
    assert.ok(made.length >= 4, `${made.length} claims`);
    gaps(made).forEach((gap) => assert.ok(gap >= 5, `${gap} s`));
  });

  test('the first poll after MQTT is lost comes at a random time, not at once', async (t) => {
    let stable = true;
    const { claims, made, time } = planner(t, { stable: () => stable, random: () => 0.9 });
    await pass(80); // the last claim is older than the quick pace
    assert.equal(made.length, 1);
    stable = false;
    const lost = time.now();
    claims.mqttLost();
    await until(() => made[1]?.trigger, 'the first poll');
    assert.equal(made[1].trigger, 'poll');
    assert.ok(made[1].at - lost >= 54, `0.9 of 60 s: ${made[1].at - lost}`);
  });

  test('a connection that keeps dropping does not put the poll off', async (t) => {
    let stable = true;
    let random = 0.5;
    const { claims, made, time } = planner(t, { stable: () => stable, random: () => random });
    await pass(80);
    stable = false;
    const lost = time.now();
    claims.mqttLost(); // in 30 s
    random = 0.99;
    for (let i = 0; i < 4; i++) {
      await pass(5);
      claims.mqttLost(); // would be 59 s from here
    }
    await until(() => made.length === 2, 'the poll');
    assert.ok(made[1].at - lost < 55, `${made[1].at - lost} s`);
  });

  test('losing MQTT does not shorten the wait after a failed claim', async (t) => {
    const { claims, made } = planner(t, { stable: () => false, random: () => 0.5, answer: { kind: 'server', status: 503 } });
    await until(() => made.length === 2, 'the second failure'); // from here on a minute
    await until(() => claims.snapshot().next?.inSeconds > 50, 'the wait');
    claims.mqttLost(); // would poll after 30 s
    assert.ok(claims.snapshot().next.inSeconds > 50, `${claims.snapshot().next.inSeconds} s`);
  });

  test('a new connection brings one claim, somewhere in the spread', async (t) => {
    let stable = true;
    const { claims, made, time } = planner(t, { stable: () => stable, random: () => 0.9 });
    await pass(80);
    stable = false;
    const connected = time.now();
    claims.mqttSubscribed();
    await until(() => made[1]?.trigger, 'the claim');
    assert.equal(made[1].trigger, 'resync');
    assert.ok(made[1].at - connected >= 4.5, `0.9 of 5 s: ${made[1].at - connected}`);
    await pass(20);
    assert.equal(made.length, 2);
  });

  test('a wait too long for a Node timer does not end at once', async () => {
    let over = false;
    const cancel = createTime().after(30 * 86_400, () => (over = true));
    await new Promise((r) => setTimeout(r, 30));
    cancel();
    assert.equal(over, false);
  });

  test('the waits after failures', () => {
    const at = (r) => ({ between: (min, max) => min + r * (max - min) });
    assert.deepEqual([1, 2, 3, 4, 9].map((n) => failureDelay(at(0), n)), [5, 30, 60, 150, 150]);
    assert.deepEqual([1, 2, 3, 4, 9].map((n) => failureDelay(at(1), n)), [10, 90, 180, 450, 450]);
  });

  test('Retry-After is a number of seconds or a date', () => {
    assert.equal(parseRetryAfter('7', 60), 7);
    assert.equal(parseRetryAfter('0', 60), 1, 'never a loop without a pause');
    assert.equal(parseRetryAfter(new Date(Date.now() - 60_000).toUTCString(), 60), 1, 'nor when a clock is wrong');
    assert.equal(parseRetryAfter(null, 60), 60);
    assert.equal(parseRetryAfter('nonsense', 60), 60);
    const inTen = parseRetryAfter(new Date(Date.now() + 10_000).toUTCString(), 60);
    assert.ok(inTen > 8 && inTen <= 10);
  });

  test('timings are changed by name, and a wrong name is an error', () => {
    assert.equal(parseTimings('').pingTimeout, 10);
    const t = parseTimings('sessionExpiry=120, renewAfter=60');
    assert.equal(t.sessionExpiry, 120);
    assert.equal(t.renewAfter, 60);
    assert.throws(() => parseTimings('renewAfer=60'), /unknown timing "renewAfer"/);
    assert.throws(() => parseTimings('renewAfter=soon'), /needs a number/);
    assert.throws(() => parseTimings('renewAfter='), /needs a number/);
  });
});
