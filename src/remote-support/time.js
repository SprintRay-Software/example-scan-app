// Every wait of the remote-command contract, and the clock they are measured with.
//
// All durations in this folder are in SECONDS, the unit the contract uses. Values the server sends
// (`schedule`, `renewAfterSeconds`, …) are not in this table: they come with each response. What is
// here is the client's own half of the contract's parameter table (§12).

export const DEFAULT_TIMINGS = Object.freeze({
  // HTTP
  httpTimeout: 10,
  throttleDefault: 60, // a 429 without Retry-After
  gatewayRetry: 3600, // 403 from the gateway: wrong key, or a route that is not there
  disabledRetry: 86_400, // DEVICE_DISABLED: one claim a day
  // claim
  claimMinInterval: 5,
  // one command
  startWithin: 60, // from the claim to the confirmed start; after that the command goes back
  startRetry: 5,
  renewEvery: 60,
  renewRetry: 15,
  maxRun: 1800,
  uploadRetry: 2,
  scanUploadWait: 600, // ScanPro is uploading a scan: let it finish first, but not forever
  shutdownGrace: 3,
  // MQTT
  connectTimeout: 15, // TCP + TLS
  connackTimeout: 15,
  subackTimeout: 10,
  pingTimeout: 10,
  stableAfter: 120,
  credentialsRetry: 300,
  credentialsCooldown: 900,
  conflictRetry: 3600,
  watchEvery: 5, // how often sleep and network changes are looked for
  // These two are the server's to decide and are null here. Setting one overrides what the server
  // sent, so that "offline for longer than the session" and "the credentials are renewed" can be
  // tested in minutes instead of an hour or a day.
  sessionExpiry: null,
  renewAfter: null,
});

/**
 * Parse `name=seconds,name=seconds` on top of the contract's values.
 * @param {string} [text]
 * @returns {object} a full set of timings
 */
export function parseTimings(text = '') {
  const timings = { ...DEFAULT_TIMINGS };
  for (const part of String(text).split(',').map((s) => s.trim()).filter(Boolean)) {
    const [name, value] = part.split('=').map((s) => s.trim());
    if (!(name in DEFAULT_TIMINGS)) {
      throw new Error(`unknown timing "${name}" (one of ${Object.keys(DEFAULT_TIMINGS).join(', ')})`);
    }
    const seconds = Number(value);
    if (!value || !Number.isFinite(seconds) || seconds < 0) throw new Error(`timing ${name} needs a number of seconds`);
    timings[name] = seconds;
  }
  return timings;
}

/**
 * The clock. `now()` is monotonic and, on Windows and macOS, keeps counting while the computer
 * sleeps — which is what the contract asks for when it says to count sleep into the credential
 * lifetime and not to trust the wall clock.
 *
 * @param {object} [opts]
 * @param {number} [opts.secondMs]  how long a "second" lasts; tests make it shorter
 * @param {() => number} [opts.random]
 */
export function createTime({ secondMs = 1000, random = Math.random } = {}) {
  // A Node timer drops the fraction of a millisecond and may fire up to one early. "At least 5 s"
  // has to stay at least 5 s.
  // And one of more than 24.8 days would end at once.
  const delay = (seconds) => (seconds > 0 ? Math.min(Math.ceil(seconds * secondMs) + 1, 2 ** 31 - 1) : 0);
  const time = {
    secondMs,
    now: () => performance.now() / secondMs,
    between: (min, max) => min + random() * (max - min),
    /** Run `fn` later. Returns the function that cancels it. */
    after(seconds, fn) {
      const timer = setTimeout(fn, delay(seconds));
      return () => clearTimeout(timer);
    },
    /** Wait. Rejects with the signal's reason when it is aborted. */
    sleep(seconds, signal) {
      return new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(signal.reason);
          return;
        }
        const onAbort = () => {
          clearTimeout(timer);
          reject(signal.reason);
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, delay(seconds));
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
  };
  return time;
}

/**
 * The wait before trying again after the n-th failure in a row (n from 1). `claim` and the final
 * report share it (§7, §8.1): 5 to 10 s, then 1, 2, 5, 5, … minutes, each spread by 0.5 to 1.5.
 */
export function failureDelay(time, failures) {
  if (failures <= 1) return time.between(5, 10);
  const minutes = [1, 2, 5][Math.min(failures - 2, 2)];
  return minutes * 60 * time.between(0.5, 1.5);
}
