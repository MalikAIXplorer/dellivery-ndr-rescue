// Client for the Dellivery TMS. Everything that talks to the TMS goes through here.
//
// The sandbox is deliberately unpleasant: 30 requests/minute per key, random 500s, and
// writes that succeed but whose response is lost. Three rules deal with that:
//   1. A sliding-window limiter per key keeps us under the limit in the first place.
//   2. 429, 5xx, timeouts and network errors are retried with backoff and jitter.
//   3. A write keeps ONE Idempotency-Key across all its retries, so replaying it is safe.
import { createHash } from 'node:crypto';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class TmsError extends Error {
  constructor(message, { status = 0, body = null, retryable = false } = {}) {
    super(message);
    this.name = 'TmsError';
    this.status = status;
    this.body = body;
    this.retryable = retryable;
  }
}

/**
 * Allows at most `limit` calls in any `windowMs` window; extra callers queue in order.
 * Background work (the feed sync) may not use the last `reserve` calls, so a customer who is
 * confirming a slot never waits behind it.
 */
export class RateLimiter {
  constructor(limit = 28, windowMs = 60_000, reserve = 0) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.reserve = reserve;
    this.sent = [];
    this.queues = { live: Promise.resolve(), background: Promise.resolve() };
  }

  acquire(lane = 'live') {
    const limit = lane === 'background' ? Math.max(1, this.limit - this.reserve) : this.limit;
    this.queues[lane] = this.queues[lane].then(async () => {
      for (;;) {
        const now = Date.now();
        this.sent = this.sent.filter((t) => now - t < this.windowMs);
        if (this.sent.length < limit) break;
        await sleep(this.windowMs - (now - this.sent[this.sent.length - limit]) + 5);
      }
      this.sent.push(Date.now());
    });
    return this.queues[lane];
  }
}

// The limit belongs to the key, not to a client object, so limiters are shared by key.
const limiters = new Map();
function limiterFor(key, limit) {
  if (!limiters.has(key)) limiters.set(key, new RateLimiter(limit, 60_000, 14));
  return limiters.get(key);
}

/** The same logical write always produces the same key, even after a restart. */
export function idempotencyKey(...parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 40);
}

export class TmsClient {
  constructor({ baseUrl, apiKey, maxAttempts = 6, timeoutMs = 8000, baseDelayMs = 250, limit = 28, lane = 'live', onAttempt = () => {} }) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.apiKey = apiKey;
    this.maxAttempts = maxAttempts;
    this.timeoutMs = timeoutMs;
    this.baseDelayMs = baseDelayMs;
    this.lane = lane;
    this.onAttempt = onAttempt;
    this.limiter = limiterFor(apiKey, limit);
  }

  async request(method, path, { body, idemKey } = {}) {
    let lastError;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      await this.limiter.acquire(this.lane);
      let retryAfterMs = 0;
      try {
        const res = await fetch(this.baseUrl + path, {
          method,
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            ...(body !== undefined && { 'Content-Type': 'application/json' }),
            ...(idemKey && { 'Idempotency-Key': idemKey }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        const text = await res.text();
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON error page */ }
        this.onAttempt({ method, path, attempt, status: res.status });
        if (res.ok && (data !== null || !text)) return data;

        const retryable = res.ok || res.status === 429 || res.status >= 500;
        lastError = new TmsError(`TMS ${method} ${path} returned ${res.status}`, { status: res.status, body: data ?? text, retryable });
        if (!retryable) throw lastError;
        retryAfterMs = (Number(res.headers.get('retry-after')) || 0) * 1000;
      } catch (err) {
        if (err instanceof TmsError && !err.retryable) throw err;
        if (!(err instanceof TmsError)) {
          this.onAttempt({ method, path, attempt, status: 0 });
          lastError = new TmsError(`TMS ${method} ${path} failed: ${err.message}`, { retryable: true });
        }
      }
      if (attempt < this.maxAttempts) {
        const backoff = this.baseDelayMs * 2 ** (attempt - 1);
        await sleep(Math.max(retryAfterMs, backoff / 2 + Math.random() * (backoff / 2)));
      }
    }
    throw lastError;
  }

  // Reads
  listNdrPage({ status = 'open', page = 1, perPage = 50 } = {}) {
    return this.request('GET', `/v1/ndr?status=${status}&page=${page}&per_page=${perPage}`);
  }

  /** Walks every page until next_page is null, dropping rows repeated by page drift. */
  async *listNdr({ status = 'open', perPage = 50, maxPages = Infinity } = {}) {
    const seen = new Set();
    let page = 1;
    for (let n = 0; page && n < maxPages; n++) {
      const res = await this.listNdrPage({ status, page, perPage });
      for (const event of rowsOf(res)) {
        const id = event.id ?? event.ndr_id ?? event.awb;
        if (seen.has(id)) continue;
        seen.add(id);
        yield event;
      }
      page = res.next_page;
    }
  }

  async getNdr(awb) {
    return rowsOf(await this.request('GET', `/v1/ndr?awb=${encodeURIComponent(awb)}`))[0] ?? null;
  }

  getShipment(awb) { return this.request('GET', `/v1/shipments/${encodeURIComponent(awb)}`); }
  getPincode(pin) { return this.request('GET', `/v1/pincodes/${encodeURIComponent(pin)}`); }

  // Writes
  write(awb, action, body, idemKey) {
    return this.request('POST', `/v1/shipments/${encodeURIComponent(awb)}/${action}`, { body, idemKey });
  }

  createWebhook(url) { return this.request('POST', '/v1/webhooks', { body: { url } }); }
  createSandboxNdr(body) { return this.request('POST', '/v1/sandbox/ndr', { body }); }
}

const rowsOf = (res) => res?.data ?? res?.items ?? res?.ndr ?? res?.events ?? res?.results ?? (Array.isArray(res) ? res : []);
