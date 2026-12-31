// The HTTP side of the contract: the three device routes (§4) and the log-bundle routes (§9.4).
//
// Nothing here throws for a bad answer and nothing here retries. Every call resolves to one
// `answer` whose `kind` says which row of the contract's error table (§10) applies, and the caller
// decides what that means for what it is doing:
//
//   ok         2xx, `body` is the parsed JSON
//   network    no answer: DNS, connection, timeout (`error` is a short stable name)
//   server     5xx
//   throttled  429, `retryAfter` in seconds
//   gateway    403 without a `code`: wrong key, or the route does not exist
//   disabled   403 DEVICE_DISABLED
//   refused    any other 4xx, with the API's `code`
//
// Never logged: the key, the MQTT username, and the query of an upload URL (§13).

import { joinUrl } from '../core/net.js';

/** A Retry-After header in seconds: a number, or an HTTP date. At least 1, so that no loop runs hot. */
export function parseRetryAfter(value, fallback) {
  if (!value) return fallback;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(1, seconds);
  const at = Date.parse(value);
  return Number.isNaN(at) ? fallback : Math.max(1, (at - Date.now()) / 1000);
}

// undici wraps the interesting part: `fetch failed`, with the socket's error as `cause`.
export function errorName(err) {
  const code = err?.code ?? err?.cause?.code ?? err?.cause?.errors?.[0]?.code;
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'dns_error';
  if (code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') return 'tcp_timeout';
  if (code === 'ECONNREFUSED') return 'tcp_refused';
  if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'UND_ERR_SOCKET') return 'connection_reset';
  if (/CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO/.test(String(code))) return 'tls_error';
  return code ? String(code).toLowerCase() : 'network_error';
}

/**
 * @param {object} opts
 * @param {string} opts.baseUrl   gateway origin
 * @param {string} opts.apiKey    sent as x-api-key, and nowhere else
 * @param {string} opts.brand     the integration's path segment
 * @param {string} opts.deviceId
 */
export function createApi({ baseUrl, apiKey, brand, deviceId, network, time, timings }) {
  const device = `/remote-support/${brand}/devices/${deviceId}`;
  const bundles = `/telemetry/${brand}/log-bundles`;

  // One request with its own timeout. `signal` stops it early; then the reason is thrown, because
  // whoever aborted is not interested in an answer.
  async function send(call, method, url, { headers, body, signal, timeout = timings.httpTimeout }) {
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal.reason);
    if (signal?.aborted) throw signal.reason;
    signal?.addEventListener('abort', onAbort, { once: true });
    const cancelTimeout = time.after(timeout, () => controller.abort(Object.assign(new Error('timeout'), { code: 'timeout' })));
    try {
      return await network.fetch(url, { method, headers, body, signal: controller.signal }, call);
    } catch (err) {
      if (signal?.aborted) throw signal.reason;
      return { error: errorName(controller.signal.aborted ? controller.signal.reason : err) };
    } finally {
      cancelTimeout();
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async function json(call, method, path, payload, { signal } = {}) {
    const res = await send(call, method, joinUrl(baseUrl, path), {
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'x-api-key': apiKey },
      body: JSON.stringify(payload),
      signal,
    });
    if (res.error) return { kind: 'network', error: res.error };

    let body = null;
    try {
      body = JSON.parse(res.text);
    } catch {
      // not JSON — an HTML error page of something in between
    }
    const { status } = res;
    const code = typeof body?.code === 'string' ? body.code : undefined;
    const answer = { status, code, body, message: body?.message };
    // A 2xx that is not a JSON object cannot be acted on; it is as good as a broken server.
    if (status >= 200 && status < 300) return { ...answer, kind: body && typeof body === 'object' ? 'ok' : 'server' };
    if (status === 429) {
      return { ...answer, kind: 'throttled', retryAfter: parseRetryAfter(res.headers.get('retry-after'), timings.throttleDefault) };
    }
    if (status >= 500) return { ...answer, kind: 'server' };
    if (status === 403 && !code) return { ...answer, kind: 'gateway' };
    if (code === 'DEVICE_DISABLED') return { ...answer, kind: 'disabled' };
    return { ...answer, kind: 'refused' };
  }

  return {
    claim: (payload, options) => json('claim', 'POST', `${device}/commands:claim`, payload, options),
    /** The one PATCH behind "started", "still running" and the result. `call` is only its name. */
    update: (call, commandId, payload, options) => json(call, 'PATCH', `${device}/commands/${commandId}`, payload, options),
    mqttCredentials: (options) => json('credentials', 'POST', `${device}/mqtt-credentials`, {}, options),

    registerBundle: (payload, options) => json('register', 'POST', bundles, payload, options),
    confirmBundle: (bundleId, options) => json('confirm', 'PATCH', `${bundles}/${bundleId}`, { status: 'uploaded' }, options),

    /**
     * PUT the zip. The URL carries its own authorisation: exactly the headers the server listed go
     * with it, and no key. `text` is the storage's XML, which holds the reason of a refusal.
     */
    async putBundle(uploadUrl, uploadHeaders, bytes, { signal } = {}) {
      const timeout = 30 + 5 * Math.ceil(bytes.length / (1024 * 1024));
      const res = await send('put', 'PUT', uploadUrl, { headers: uploadHeaders, body: bytes, signal, timeout });
      if (res.error) return { kind: 'network', error: res.error };
      if (res.status === 200 || res.status === 204) return { kind: 'ok', status: res.status };
      if (res.status >= 500) return { kind: 'server', status: res.status };
      return { kind: 'refused', status: res.status, expired: /expired/i.test(res.text) };
    },
  };
}

/** One answer in a few words, for the log and for `errorMessage`. Holds no secret by construction. */
export function describeAnswer(answer) {
  if (answer.kind === 'network') return answer.error;
  return `HTTP ${answer.status}${answer.code ? ` ${answer.code}` : ''}`;
}
