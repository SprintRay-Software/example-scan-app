// Remote commands: the client side of SprintRay's remote-command contract (v1.1), as the ScanOS
// local server has to implement it. SprintRay support issues a command for this computer; this
// claims it, runs it, uploads the result and reports.
//
// Off unless it is switched on, and the client — the MQTT library included — is not loaded before.
// (time.js and sim.js are: they check the settings and the switches at startup.)
//
//   claims.js     when to ask for a command
//   mqtt-link.js  being told that there is one
//   executor.js   lease, journal, final report, recovery after a crash
//   logs-collect.js, collect.js, upload.js   the one command there is
//   sim.js, network.js   what a test can switch; not part of the contract
//
// Section numbers in the comments are the contract's.

import { tmpdir, networkInterfaces } from 'node:os';
import { join } from 'node:path';

import { exampleSerialNumber } from '../telemetry.js';
import { createApi } from './api.js';
import { createClaims } from './claims.js';
import { createExecutor } from './executor.js';
import { openJournal } from './journal.js';
import { createLogsCollect } from './logs-collect.js';
import { createMqttLink } from './mqtt-link.js';
import { createNetwork } from './network.js';
import { openServiceLog } from './service-log.js';
import { applyRemoteSimPatch, defaultRemoteSim, describeRemoteSim } from './sim.js';
import { createTime, DEFAULT_TIMINGS, failureDelay } from './time.js';

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function addresses() {
  return Object.values(networkInterfaces())
    .flat()
    .filter((a) => !a.internal && !(a.family === 'IPv6' && a.scopeid !== 0))
    .map((a) => a.address)
    .sort()
    .join(' ');
}

// The one runtime dependency of this app, needed only here.
async function loadMqtt() {
  try {
    return (await import('mqtt')).default;
  } catch (err) {
    if (err?.code !== 'ERR_MODULE_NOT_FOUND') throw err;
    throw new Error('remote commands need the mqtt package: run npm install', { cause: err });
  }
}

/**
 * Start the client. It runs until `stop()`.
 *
 * @param {object} opts
 * @param {{ baseUrl: string, apiKey: string, brand: string, timings?: object }} opts.config
 * @param {string} opts.deviceId      the same value telemetry and /status report
 * @param {string} opts.stateDir
 * @param {{ localServerVersion: string, scanProVersion?: string, installPath: string, build?: string, scannerSerial?: string }} opts.app
 * @param {() => boolean} [opts.isUploadingScans]
 * @param {(msg: string) => void} [opts.log]
 * @param {object} [opts.sim]         the switches; shared with whoever keeps changing them
 * @param {() => void} [opts.crash]   how a simulated crash ends this process
 * @param {object} [opts.testing]     { secondMs, random, openSocket, tempRoot }
 */
export async function startRemoteSupport({
  config,
  deviceId,
  stateDir,
  app,
  isUploadingScans = () => false,
  log: echo = () => {},
  sim = defaultRemoteSim(),
  crash = () => process.kill(process.pid, 'SIGKILL'),
  testing = {},
}) {
  const { MqttClient } = await loadMqtt();
  const timings = config.timings ?? DEFAULT_TIMINGS;
  const time = createTime(testing);
  const dir = join(stateDir, 'remote-support');
  const log = openServiceLog(join(dir, 'SprintRayScanService.log'), echo);
  log.hide(config.apiKey);

  const network = createNetwork({ time, sim, log, openSocket: testing.openSocket });
  network.set(sim.network, sim.networkSeconds);
  const api = createApi({ ...config, deviceId, network, time, timings });

  // Where the simulator steps in. A crash is a real one: nothing after this line runs.
  async function reached(step) {
    if (sim.crashAt === step) {
      log(`simulated: crash after "${step}"`);
      await crash(step);
    }
    if (sim.cutAt === step) {
      sim.cutAt = null;
      network.set('down', sim.cutSeconds);
    }
  }

  const executor = createExecutor({
    api, time, timings, log, reached,
    journal: openJournal(join(dir, 'journal.json'), log),
    tempRoot: testing.tempRoot ?? tmpdir(),
    handlers: {
      'logs.collect': createLogsCollect({
        api, time, timings, sim, log, deviceId, reached,
        app: { version: app.scanProVersion ?? app.localServerVersion, installPath: app.installPath, build: app.build },
        scannerSerial: app.scannerSerial || exampleSerialNumber(deviceId),
        isUploadingScans: () => sim.scanUploading || isUploadingScans(),
      }),
    },
  });

  let stopped = false;
  const stopping = new AbortController();

  // The word an unfinished journal ends with. Something unexpected — a full disk, most likely — must
  // not leave the journal behind with nobody working on it: that would be the last claim ever.
  async function untilDone(job) {
    for (let failures = 0; ; ) {
      try {
        return (await job()) ?? 'finished';
      } catch (err) {
        failures += 1;
        log(`command: unexpected ${err.code ?? err.name}: ${err.message}`);
        await time.sleep(failureDelay(time, failures), stopping.signal).catch(() => {});
        if (stopped) return 'stopped';
        job = () => executor.recover();
      }
    }
  }

  async function finish(job) {
    const outcome = await untilDone(job);
    if (outcome === 'disabled') deviceDisabled();
    return outcome;
  }

  const claims = createClaims({
    time, timings, log,
    isMqttStable: () => link.stable,
    claim: async (trigger, signal) => {
      const answer = await api.claim(
        {
          localServerVersion: app.localServerVersion.slice(0, 32),
          ...(app.scanProVersion ? { scanProVersion: app.scanProVersion.slice(0, 32) } : {}),
          supportedTypes: ['logs.collect'],
          mqttState: link.state,
          ...(link.state !== 'connected' && link.error ? { mqttError: link.error.slice(0, 64) } : {}),
          trigger,
        },
        { signal }
      );
      // The ids end up in paths and URLs. One that is not an id is a broken answer.
      const command = answer.kind === 'ok' ? answer.body.command : null;
      if (command && !(GUID.test(command.commandId) && GUID.test(command.leaseId))) return { kind: 'server', status: 'unusable' };
      return answer;
    },
    onCommand: (command) => finish(() => executor.run(command)),
    // The first claim opens the way for MQTT, answered or not: the two fail independently. From then
    // on an answer decides whether MQTT is wanted (§5.5).
    onSettled: (answered) => {
      if (stopped) return;
      if (answered || !link.running) link.follow(claims.schedule.mqttEnabled);
    },
    onDeviceDisabled: () => deviceDisabled(),
  });

  const link = createMqttLink({
    MqttClient, api, network, time, timings, log,
    spreadSeconds: () => claims.schedule.spreadSeconds,
    onSubscribed: () => claims.mqttSubscribed(),
    onNotification: () => claims.want('notification'),
    onLost: () => claims.mqttLost(),
    onStable: () => claims.replan(),
    onDeviceDisabled: () => deviceDisabled(),
  });

  // DEVICE_DISABLED, from whichever call. A running command finds out by its own next call.
  function deviceDisabled() {
    if (stopped) return;
    log('SprintRay switched this computer off: no MQTT, no polling, one claim a day');
    link.stop();
    claims.sleepUntilEnabled();
  }

  // Sleep and network changes. A tick that comes much too late means that the computer slept.
  let lastTick = Date.now();
  let lastAddresses = addresses();
  const watcher = setInterval(() => {
    const now = Date.now();
    const late = (now - lastTick) / time.secondMs - timings.watchEvery;
    lastTick = now;
    if (late > 2 * timings.watchEvery) {
      log(`the computer slept for about ${Math.round(late)} s`);
      link.wake();
    }
    const current = addresses();
    if (current !== lastAddresses) {
      log('the network addresses changed');
      if (lastAddresses === '' && current !== '') link.networkAvailable();
      else link.probe();
      lastAddresses = current;
    }
  }, timings.watchEvery * time.secondMs);

  log(`remote commands on: ${config.baseUrl}, brand ${config.brand}, device ${deviceId}`);
  log(`simulator switches: ${describeRemoteSim(sim)}`);

  // Startup (§4.1): the journal, then the first claim, then MQTT — which does not wait for the
  // commands that claim may bring, only for its answer.
  finish(() => executor.recover()).then((outcome) => {
    if (!stopped && outcome !== 'stopped') claims.start();
  });

  return {
    deviceId,
    sim,
    log,

    snapshot: () => ({
      deviceId,
      mqtt: link.snapshot(),
      claims: claims.snapshot(),
      command: executor.current
        ? { commandId: executor.current.commandId, phase: executor.current.phase, type: executor.current.type }
        : null,
      sim,
    }),

    /** Change switches while running. */
    patch(patch) {
      applyRemoteSimPatch(sim, patch);
      if ('network' in patch) network.set(sim.network, patch.networkSeconds ?? null);
      log(`simulator switches: ${describeRemoteSim(sim)}`);
    },

    async stop() {
      if (stopped) return;
      stopped = true;
      stopping.abort(new Error('stopping'));
      clearInterval(watcher);
      claims.stop();
      await Promise.all([executor.stop(), link.stop()]);
      network.close();
      log('remote commands stopped');
    },
  };
}

export { applyRemoteSimPatch, defaultRemoteSim, describeRemoteSim } from './sim.js';
