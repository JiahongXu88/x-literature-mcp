/**
 * The only place in the server that opens a network connection for metadata. Used by the opt-in
 * discovery tools; the seven local tools never reach this module. (The PDF downloader has its own
 * transport, because it has stricter rules about where it may connect; see download.ts.)
 *
 * Guarantees every caller can rely on:
 *  - one request at a time per provider, never closer together than the provider's rules
 *    (arXiv: at least 3 seconds; Crossref: about 1 second; OpenAlex: 200 ms), between retries too,
 *  - a hard timeout and a body-size limit,
 *  - redirects followed only to the same origin (scheme, host, port): a source cannot steer the
 *    request to another host, such as a private address or the metadata service of a cloud machine,
 *  - at most one automatic retry, and only for a short, announced wait (429 / 5xx),
 *  - a cool-down of the WHOLE provider after a rate limit, so a busy agent does not hammer the API
 *    through another URL,
 *  - a result that says exactly what happened: the answer (and whether it came from the cache), or
 *    one of a few named failures.
 */

import { createHash } from "node:crypto";

import type { DiscoveryConfig } from "./config.js";
import type { ResponseCache } from "./cache.js";

export type HttpFailureKind = "timeout" | "network" | "http_error" | "rate_limited" | "too_large";

export interface HttpFailure {
  ok: false;
  kind: HttpFailureKind;
  status: number | null;
  /** start of the response body, for the message; never longer than 300 characters */
  excerpt: string;
  /** seconds the server asked to wait, when it said so */
  retry_after_s: number | null;
  message: string;
}

export interface HttpSuccess {
  ok: true;
  status: number;
  body: string;
  headers: Record<string, string>;
  /** true when the body came from the local response cache instead of the provider */
  from_cache: boolean;
}

export type HttpResult = HttpSuccess | HttpFailure;

export interface HttpGetOptions {
  /** seconds a successful response stays in the cache */
  ttlS: number;
  accept: string;
  /** sends the configured OpenAlex key in the Authorization header */
  auth?: "openalex";
}

export interface HttpEnv {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** x-literature-mcp identifies itself; no machine-specific or personal data in it */
export const USER_AGENT = "x-literature-mcp (+https://github.com/JiahongXu88/x-literature-mcp)";

/** minimum distance between two requests to the same provider */
export const MIN_INTERVAL_MS: Readonly<Record<string, number>> = { openalex: 200, crossref: 1000, arxiv: 3200 };
/** longest announced wait the gateway accepts for an automatic retry */
export const MAX_AUTO_RETRY_WAIT_S = 2.5;
export const MAX_BODY_BYTES = 8 * 1024 * 1024;
/** redirects followed in a chain, each one only to the same origin */
export const MAX_REDIRECTS = 3;
const COOLDOWN_MIN_S = 5;
const COOLDOWN_MAX_S = 900;
const RETRYABLE_STATUS = new Set([500, 502, 503, 504]);

/** Whether `location` leads to exactly the scheme, host and port of `from` (and is http or https). */
function sameOrigin(location: string, from: string): boolean {
  try {
    const target = new URL(location, from);
    return (target.protocol === "https:" || target.protocol === "http:") && target.origin === new URL(from).origin;
  } catch {
    return false;
  }
}

/** The error a fetch or a body read raises when the deadline passed. */
function isAbort(error: unknown): boolean {
  const name = error instanceof Error ? error.name : "";
  return name === "TimeoutError" || name === "AbortError";
}

export function cacheKey(provider: string, url: string): string {
  return createHash("sha256").update(`${provider}\n${url}`).digest("hex").slice(0, 40);
}

/** `Retry-After` as seconds from now; null when absent or unreadable */
export function retryAfterSeconds(value: string | null | undefined, now: number): number | null {
  if (value === null || value === undefined || value === "") return null;
  const text = value.trim();
  if (/^\d+(?:\.\d+)?$/u.test(text)) return Number(text);
  const date = Date.parse(text);
  return Number.isNaN(date) ? null : Math.max(0, (date - now) / 1000);
}

function failure(kind: HttpFailureKind, status: number | null, excerpt: string, retryAfterS: number | null, message: string): HttpFailure {
  return { ok: false, kind, status, excerpt: excerpt.slice(0, 300), retry_after_s: retryAfterS, message };
}

async function readBodyLimited(response: Response, maxBytes: number): Promise<{ ok: true; body: string } | { ok: false; tooLarge: boolean }> {
  if (response.body === null) return { ok: true, body: "" };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return { ok: false, tooLarge: true };
    }
    chunks.push(value);
  }
  return { ok: true, body: Buffer.concat(chunks).toString("utf8") };
}

export class HttpGateway {
  private readonly last = new Map<string, number>();
  private readonly queue = new Map<string, Promise<void>>();
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(
    private readonly cfg: DiscoveryConfig,
    private readonly cache: ResponseCache | null,
    env: HttpEnv = {},
  ) {
    this.fetchImpl = env.fetchImpl ?? fetch;
    this.sleep = env.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.now = env.now ?? (() => Date.now());
  }

  /** GET one URL; calls to the same provider run one after another. */
  get(provider: string, url: string, options: HttpGetOptions): Promise<HttpResult> {
    const previous = this.queue.get(provider) ?? Promise.resolve();
    const result = previous.then(() => this.once(provider, url, options));
    this.queue.set(
      provider,
      result.then(
        () => undefined,
        () => undefined,
      ),
    );
    return result;
  }

  private async pace(provider: string): Promise<void> {
    const last = this.last.get(provider);
    const interval = MIN_INTERVAL_MS[provider] ?? 500;
    if (last === undefined) return;
    const wait = last + interval - this.now();
    if (wait > 0) await this.sleep(wait);
  }

  private async once(provider: string, url: string, options: HttpGetOptions): Promise<HttpResult> {
    if (this.cache !== null) {
      // one cool-down per provider: after a rate limit, no request to it is sent for a while
      const cool = await this.cache.cooldown(provider);
      if (cool !== null) {
        return failure(
          "rate_limited",
          cool.http_status,
          "",
          cool.retry_after_s,
          `not sent: ${provider} rate-limited an earlier request and stays paused for ${Math.ceil((cool.until - this.now()) / 1000)} more seconds`,
        );
      }
      const hit = await this.cache.get(cacheKey(provider, url));
      if (hit !== null) {
        return { ok: true, status: hit.status, body: hit.body, headers: { "content-type": hit.content_type ?? "application/json" }, from_cache: true };
      }
    }
    const headers: Record<string, string> = { accept: options.accept, "user-agent": USER_AGENT };
    if (options.auth === "openalex" && this.cfg.openalexKey !== null) headers.authorization = `Bearer ${this.cfg.openalexKey}`;
    for (let attempt = 0; ; attempt += 1) {
      // also before a retry: the provider's minimum interval holds for every request
      await this.pace(provider);
      const signal = AbortSignal.timeout(this.cfg.timeoutMs);
      const timeoutMessage = `${provider} did not answer within ${this.cfg.timeoutMs / 1000} seconds`;
      let response: Response;
      let target = url;
      try {
        // redirects are decided here, not by the HTTP library
        response = await this.fetchImpl(target, { headers, redirect: "manual", signal });
        this.last.set(provider, this.now());
        for (let hop = 1; response.status >= 300 && response.status < 400; hop += 1) {
          const location = response.headers.get("location");
          await response.body?.cancel().catch(() => undefined);
          if (location === null) return failure("http_error", response.status, "", null, `${provider} answered HTTP ${response.status} without a target`);
          if (!sameOrigin(location, target)) return failure("http_error", response.status, "", null, `${provider} answered HTTP ${response.status} with a redirect to another address, which is not followed (${location.slice(0, 120)})`);
          if (hop > MAX_REDIRECTS) return failure("http_error", response.status, "", null, `${provider} answered with more than ${MAX_REDIRECTS} redirects`);
          target = new URL(location, target).toString();
          // a redirected request is a request like any other: the provider's interval holds for it too
          await this.pace(provider);
          response = await this.fetchImpl(target, { headers, redirect: "manual", signal });
          this.last.set(provider, this.now());
        }
      } catch (error) {
        const timedOut = isAbort(error);
        this.last.set(provider, this.now());
        return failure(timedOut ? "timeout" : "network", null, "", null, timedOut ? timeoutMessage : `cannot reach ${provider}: ${error instanceof Error ? error.message : String(error)}`);
      }
      let body: string;
      try {
        const read = await readBodyLimited(response, MAX_BODY_BYTES);
        if (!read.ok) {
          return failure("too_large", response.status, "", null, `${provider} returned more than ${MAX_BODY_BYTES / 1024 / 1024} MB`);
        }
        body = read.body;
      } catch (error) {
        // the deadline covers the body as well: a source that stops sending is a timeout, not a cut-off
        return failure(isAbort(error) ? "timeout" : "network", response.status, "", null, isAbort(error) ? timeoutMessage : `the answer of ${provider} was cut off: ${error instanceof Error ? error.message : String(error)}`);
      }
      const out: HttpSuccess = { ok: true, status: response.status, body, headers: Object.fromEntries(response.headers), from_cache: false };
      const excerpt = body.replace(/\s+/gu, " ").trim();
      if (response.status === 200) {
        if (this.cache !== null) {
          await this.cache.set(cacheKey(provider, url), { format: 1, status: 200, body, content_type: response.headers.get("content-type"), fetched_at: new Date(this.now()).toISOString(), expires_at: this.now() + options.ttlS * 1000 });
        }
        return out;
      }
      if (response.status === 429) {
        const wait = retryAfterSeconds(response.headers.get("retry-after"), this.now());
        if (wait !== null && wait <= MAX_AUTO_RETRY_WAIT_S && attempt < 1) {
          await this.sleep(wait * 1000 + 50);
          continue;
        }
        // a longer announced wait, or none at all: pause the whole provider instead of retrying
        const cooldownS = Math.min(Math.max(wait ?? 30, COOLDOWN_MIN_S), COOLDOWN_MAX_S);
        if (this.cache !== null) await this.cache.setCooldown(provider, { format: 1, until: this.now() + cooldownS * 1000, retry_after_s: wait, http_status: 429 });
        return failure("rate_limited", 429, excerpt, wait, `${provider} rate-limited the request (HTTP 429)${wait !== null ? `; retry after ${Math.ceil(wait)} seconds` : ""}`);
      }
      if (RETRYABLE_STATUS.has(response.status)) {
        const wait = retryAfterSeconds(response.headers.get("retry-after"), this.now()) ?? 0.6;
        if (attempt < 1 && wait <= MAX_AUTO_RETRY_WAIT_S) {
          await this.sleep(wait * 1000);
          continue;
        }
      }
      return failure("http_error", response.status, excerpt, null, `${provider} answered HTTP ${response.status}`);
    }
  }
}

export function isTransient(failure: HttpFailure): boolean {
  return failure.kind === "timeout" || failure.kind === "network" || failure.kind === "rate_limited";
}
