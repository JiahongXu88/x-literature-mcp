/**
 * On-disk cache of public API responses (and of rate-limit cool-downs), so repeated tool calls and
 * long agent sessions do not ask OpenAlex, Crossref or arXiv for the same answer again.
 *
 * Entries hold only what a public API returned for a public query (and the URL that was asked; a key
 * or contact address is never part of either). They are keyed by a hash of the request URL, written
 * best effort (a failed write only costs a later request) and never block a call.
 *
 * The cache lives in its own folder (`<X_LIT_CACHE_DIR>/discovery` unless `X_LIT_DISCOVERY_CACHE`
 * says otherwise) and is independent of the PDF text cache of the local library: nothing here reads
 * or writes `papers/` or `manifests/`, so an older and a newer server can share one cache root.
 */

import { readdir, readFile, stat, unlink } from "node:fs/promises";
import { join } from "node:path";

import { publishMemo } from "../store.js";

/** bumped whenever the meaning of the stored fields changes; entries of another format are ignored */
const FORMAT = 1;

export interface CachedResponse {
  format: number;
  status: number;
  body: string;
  content_type: string | null;
  fetched_at: string;
  /** epoch milliseconds after which the entry is not used */
  expires_at: number;
}

export interface Cooldown {
  format: number;
  /** epoch milliseconds until which requests to this provider are not sent */
  until: number;
  retry_after_s: number | null;
  http_status: number;
}

const PRUNE_AFTER_WRITES = 40;
const PRUNE_AGE_MS = 7 * 24 * 3600 * 1000;

async function readJson(path: string): Promise<unknown | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch {
    return undefined;
  }
}

export class ResponseCache {
  private writes = 0;

  /** `now` is the wall clock in epoch milliseconds (the tests pass a fake one) */
  constructor(
    readonly dir: string,
    private readonly now: () => number = () => Date.now(),
  ) {}

  private responsePath(key: string): string {
    return join(this.dir, "response", key.slice(0, 2), `${key}.json`);
  }

  /** one cool-down per provider (not per URL): after a 429 the whole provider pauses */
  private cooldownPath(provider: string): string {
    return join(this.dir, "cooldown", `${provider.replace(/[^a-z]/gu, "_")}.json`);
  }

  async get(key: string): Promise<CachedResponse | null> {
    const value = await readJson(this.responsePath(key));
    if (value === null || typeof value !== "object") return null;
    const entry = value as CachedResponse;
    if (entry.format !== FORMAT || typeof entry.body !== "string" || typeof entry.expires_at !== "number") return null;
    if (entry.expires_at <= this.now()) return null;
    return entry;
  }

  async set(key: string, entry: CachedResponse): Promise<void> {
    const path = this.responsePath(key);
    await this.write(path, JSON.stringify({ ...entry, format: FORMAT }));
    this.writes += 1;
    if (this.writes % PRUNE_AFTER_WRITES === 0) await this.prune(join(this.dir, "response", key.slice(0, 2)));
  }

  async cooldown(provider: string): Promise<Cooldown | null> {
    const value = await readJson(this.cooldownPath(provider));
    if (value === null || typeof value !== "object") return null;
    const entry = value as Cooldown;
    if (entry.format !== FORMAT || typeof entry.until !== "number" || entry.until <= this.now()) return null;
    return entry;
  }

  async setCooldown(provider: string, entry: Cooldown): Promise<void> {
    await this.write(this.cooldownPath(provider), JSON.stringify({ ...entry, format: FORMAT }));
  }

  private async write(path: string, content: string): Promise<void> {
    try {
      await publishMemo(path, content);
    } catch {
      // best effort by design
    }
  }

  /** removes week-old files of one shard (temporary files of interrupted writes are swept as well) */
  private async prune(shard: string): Promise<void> {
    try {
      const now = Date.now();
      for (const name of await readdir(shard)) {
        const full = join(shard, name);
        try {
          const st = await stat(full);
          if (st.isFile() && now - st.mtimeMs > PRUNE_AGE_MS) await unlink(full);
        } catch {
          // ignore one unreadable entry
        }
      }
    } catch {
      // the shard does not exist yet
    }
  }
}
