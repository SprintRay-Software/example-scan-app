// Simulator switches of the remote-command client. NONE of this is in the contract: a real
// SprintRayScanService has no such knobs. They exist so that every case of the joint test — a
// crash at an awkward moment, a cable pulled at another, a firewall that swallows MQTT — can be
// produced on demand on one desk.
//
// Set at startup by env / CLI flags, and while running through `/scanpro/v1/_sim/remote-support`.

// Where a crash or a network cut can be placed. Each name is the last thing that has happened.
export const STEPS = Object.freeze([
  'claimed', // the journal is written, nothing has been reported
  'running', // the server confirmed the start
  'collecting', // the logs are read, the zip is not written yet
  'uploading', // the zip is in the object storage, not confirmed
  'uploaded', // the bundle is confirmed, the result is not reported
  'reporting', // the final report is in the journal, not sent
  'reported', // the server has the final report, the journal is still there
]);

// `down`: nothing gets out. `mqtt-down`: a firewall drops MQTT and lets HTTPS through.
export const NETWORK_MODES = Object.freeze(['up', 'down', 'mqtt-down']);

// The calls whose answer can be lost: the server handles the request, the client never hears.
export const CALLS = Object.freeze(['claim', 'running', 'renew', 'result', 'credentials', 'register', 'put', 'confirm']);

// `connected`: attached and idle. `busy`: ScanPro is scanning. `none`: no scanner on this computer.
export const SCANNER_STATES = Object.freeze(['connected', 'busy', 'none']);

export function defaultRemoteSim() {
  return {
    crashAt: null,
    network: 'up',
    networkSeconds: null, // back to `up` after this long; null = until it is switched back
    cutAt: null, // take the network `down` when this step is reached …
    cutSeconds: 60, // … for this long
    loseResponse: null, // once, then it clears itself
    slowCollectSeconds: 0,
    scanner: 'connected',
    scanUploading: false,
    noLogs: false,
    logSizeMb: 0,
  };
}

const oneOf = (list, nullable) => (key, value) => {
  if (nullable && (value === null || value === '')) return null;
  if (!list.includes(value)) throw new Error(`${key} must be one of ${list.join(', ')}${nullable ? ', or null' : ''}`);
  return value;
};
const amount = (nullable) => (key, value) => {
  if (nullable && value === null) return null;
  const n = Number(value);
  if (value === null || value === '' || !Number.isFinite(n) || n < 0) throw new Error(`${key} must be a non-negative number`);
  return n;
};
const flag = (key, value) => {
  if (typeof value !== 'boolean') throw new Error(`${key} must be true or false`);
  return value;
};

const CHECKS = {
  crashAt: oneOf(STEPS, true),
  network: oneOf(NETWORK_MODES),
  networkSeconds: amount(true),
  cutAt: oneOf(STEPS, true),
  cutSeconds: amount(),
  loseResponse: oneOf(CALLS, true),
  slowCollectSeconds: amount(),
  scanner: oneOf(SCANNER_STATES),
  scanUploading: flag,
  noLogs: flag,
  logSizeMb: amount(),
};

/** Validate a patch and apply it as a whole: one bad value changes nothing. */
export function applyRemoteSimPatch(sim, patch = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('expected a JSON object of switches');
  const next = {};
  for (const [key, value] of Object.entries(patch)) {
    if (!CHECKS[key]) throw new Error(`unknown simulator switch "${key}"`);
    next[key] = CHECKS[key](key, value);
  }
  return Object.assign(sim, next);
}

/** The switches that are not at their default, for one log line. */
export function describeRemoteSim(sim) {
  const defaults = defaultRemoteSim();
  const set = Object.keys(defaults).filter((k) => sim[k] !== defaults[k]).map((k) => `${k}=${sim[k]}`);
  return set.length > 0 ? set.join(' ') : 'none';
}
