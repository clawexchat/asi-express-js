/**
 * asi-express: a tiny read-only client for the ASI.EXPRESS search API (v0.1.2).
 *
 * ESM, global fetch (Node 18+ or a browser), no dependencies. Three lines to a first result:
 *
 *   import { Client } from "./asi-express.mjs";
 *   console.log((await new Client().search("weather")).results[0].name);
 *
 * Rules kept by this client (same as the Python client): no telemetry, no analytics call, no key logging, no key in URLs,
 * no environment variables read, no automatic retry (one polite wait on a 429 only when the caller passes retryOn429: true),
 * redirects are refused so a key is never sent to another host. Results are returned exactly as the server sent them, with
 * its third_party_notice field kept: the entries are third-party listings, not checked or endorsed by us.
 */
export const VERSION = "0.1.2";
export const DEFAULT_BASE_URL = "https://asi.express";
export const MAX_BODY_BYTES = 2 * 1024 * 1024;
export const MAX_PAGES = 200;
const MAX_Q = 200;
const MAX_LIMIT = 10;

export class AsiExpressError extends Error {
  constructor(message) { super(message); this.name = new.target.name; }
}
export class BadRequest extends AsiExpressError {}
export class NotFound extends AsiExpressError {}
export class SearchPaused extends AsiExpressError {}
export class ServerError extends AsiExpressError {}
export class RateLimited extends AsiExpressError {
  constructor(message, retryAfter = null) { super(message); this.retryAfter = retryAfter; }
}

const intOrNull = (v) => {
  if (v === null || v === undefined || !/^\s*-?\d+\s*$/.test(String(v))) return null;
  return parseInt(v, 10);
};
const isInt = (v) => Number.isInteger(v);
// Retry-After is either whole seconds or an HTTP date; a date in the past or an unreadable value gives null.
const retryAfterSeconds = (v) => {
  const n = intOrNull(v);
  if (n !== null) return n;
  const t = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isNaN(t) ? null : Math.max(0, Math.ceil((t - Date.now()) / 1000));
};

export class Client {
  #key;
  #fetch;
  #sleep;

  constructor({ baseUrl = DEFAULT_BASE_URL, key = null, timeoutMs = 15000, fetch: fetchImpl = globalThis.fetch,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
    let u = null;
    try { u = typeof baseUrl === "string" ? new URL(baseUrl) : null; } catch { u = null; }
    if (!u || !u.hostname || u.username || u.password ||
        !(u.protocol === "https:" || (u.protocol === "http:" && ["127.0.0.1", "localhost"].includes(u.hostname)))) {
      throw new TypeError("baseUrl must be https:// (plain http only for 127.0.0.1 / localhost tests)");
    }
    if (typeof fetchImpl !== "function") throw new TypeError("no fetch available (Node 18+ or a browser is needed)");
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.timeoutMs = timeoutMs;
    this.#key = key;
    this.#fetch = fetchImpl;
    this.#sleep = sleep;
  }

  toString() { return `Client(baseUrl=${this.baseUrl}, key=${this.#key ? "set" : "null"})`; }
  toJSON() { return { baseUrl: this.baseUrl, key: this.#key ? "set" : null }; }

  async _get(path, params = null) {
    let url = this.baseUrl + path;
    if (params) url += "?" + new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString();
    const headers = { accept: "application/json" };
    if (this.#key) headers.authorization = "Bearer " + this.#key;
    let res, raw;
    try {
      res = await this.#fetch(url, { method: "GET", headers, redirect: "manual", signal: AbortSignal.timeout(this.timeoutMs) });
      raw = await readCapped(res, MAX_BODY_BYTES);
    } catch (e) {
      if (e instanceof AsiExpressError) throw e;
      throw new ServerError("network error: " + (e && e.name ? e.name : "Error"));
    }
    const status = res.status;
    let body = null;
    try { body = raw.length ? JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)) : {}; } catch { body = null; }
    const hdr = (n) => res.headers.get(n);
    const rate = { limit: intOrNull(hdr("x-ratelimit-limit")), remaining: intOrNull(hdr("x-ratelimit-remaining")) };
    const isObj = body !== null && typeof body === "object" && !Array.isArray(body);
    if (status === 200 && isObj) return [body, rate];
    if (status === 200) throw new ServerError("unexpected answer: HTTP 200 but the body is not a JSON object");
    const err = isObj && body.error && typeof body.error === "object" ? body.error : {};
    const hint = String(err.hint || "");
    const code = String(err.code || "");
    if (status === 400) throw new BadRequest(hint || "bad request");
    if (status === 404) throw new NotFound(hint || "not found");
    if (status === 429) {
      let ra = retryAfterSeconds(hdr("retry-after"));
      if (ra === null) ra = intOrNull(err.retry_after_seconds);
      throw new RateLimited(hint || "rate limited", ra);
    }
    if (status === 503 && code === "search_paused") throw new SearchPaused(hint || "searching is paused for today");
    if ((status >= 300 && status < 400) || res.type === "opaqueredirect") throw new ServerError(`refused a redirect (HTTP ${status})`);
    throw new ServerError(`HTTP ${status}` + (hint ? ": " + hint : ""));
  }

  /** One page of results: the server's JSON plus a `rate` object {limit, remaining}. cursor is the previous next_cursor, unchanged. */
  async search(q, { limit = 10, cursor = null, retryOn429 = false } = {}) {
    if (typeof q !== "string" || q.length < 1 || q.length > MAX_Q) throw new BadRequest(`q must be 1 to ${MAX_Q} characters`);
    if (!isInt(limit) || limit < 1 || limit > MAX_LIMIT) throw new BadRequest(`limit must be 1 to ${MAX_LIMIT}`);
    const params = { q, limit };
    if (cursor !== null && cursor !== undefined) params.cursor = cursor;
    const tries = retryOn429 ? 2 : 1;
    for (let i = 0; i < tries; i++) {
      try {
        const [body, rate] = await this._get("/search", params);
        return { ...body, rate };
      } catch (e) {
        if (!(e instanceof RateLimited) || i + 1 >= tries) throw e;
        await this.#sleep(Math.min(Math.max(e.retryAfter || 1, 0), 30) * 1000);
      }
    }
  }

  /** Async iterator over results, following next_cursor; stops at maxResults (never without a cap). */
  async *searchAll(q, { maxResults = 50, pageSize = 10 } = {}) {
    if (!isInt(maxResults) || maxResults < 1 || maxResults > 1000) throw new BadRequest("maxResults must be 1 to 1000");
    let got = 0;
    let cursor = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      if (got >= maxResults) return;
      const p = await this.search(q, { limit: Math.min(pageSize, MAX_LIMIT), cursor });
      if (!Array.isArray(p.results) || p.results.length === 0) return;
      for (const r of p.results) {
        yield r;
        if (++got >= maxResults) return;
      }
      cursor = p.next_cursor;
      if (!cursor) return;
    }
  }

  /** Catalog size and the like (the server caches it for up to an hour). */
  async stats() {
    const [body, rate] = await this._get("/api/v1/stats");
    return { ...body, rate };
  }
}

async function readCapped(res, max) {
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) { try { await reader.cancel(); } catch { /* ignore */ } throw new ServerError(`answer larger than ${max} bytes refused`); }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}
