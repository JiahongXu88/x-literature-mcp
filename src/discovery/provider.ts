/**
 * What the three network providers have in common: the query every provider translates into its own
 * syntax, the context they run in, and the translation of HTTP outcomes into named source statuses.
 */

import type { DiscoveryConfig } from "./config.js";
import type { HttpFailure, HttpResult } from "./http.js";
import type { HttpGateway } from "./http.js";
import type { ProviderState, SourceName, SourceStatus } from "./types.js";

export type MatchMode = "phrase" | "words" | "boolean";
export type SearchIn = "default" | "title" | "fulltext";
export type SortMode = "relevance" | "cited" | "newest";

export interface QuerySpec {
  text?: string;
  match: MatchMode;
  searchIn: SearchIn;
  yearFrom?: number;
  yearTo?: number;
  types?: string[];
  /** journal or proceedings name, ISSN, or (OpenAlex) source id */
  venue?: string;
  oaOnly: boolean;
}

export interface PageSpec {
  /** 1-based */
  page: number;
  perPage: number;
  sort: SortMode;
}

export interface ProviderContext {
  http: HttpGateway;
  cfg: DiscoveryConfig;
  now: () => Date;
}

export interface ProviderResult<T> {
  status: SourceStatus;
  data: T | null;
}

export function ok(source: SourceName, extra: Partial<SourceStatus> = {}): SourceStatus {
  return { source, status: "ok", ...extra };
}

export function state(source: SourceName, value: ProviderState, message?: string, extra: Partial<SourceStatus> = {}): SourceStatus {
  return { source, status: value, ...(message ? { message } : {}), ...extra };
}

function providerMessage(failure: HttpFailure): string {
  const text = failure.excerpt;
  try {
    const json = JSON.parse(text) as { message?: unknown; error?: unknown; reason?: unknown };
    if (typeof json.message === "string") return json.message;
    if (typeof json.error === "string") return json.error;
  } catch {
    // not JSON: fall through
  }
  return text;
}

/**
 * Adds whether the answer came from the local response cache. Only a successful request says so:
 * a failure is never dressed up as a cache state.
 */
export function fromHttp(status: SourceStatus, result: HttpResult): SourceStatus {
  return result.ok ? { ...status, cache: result.from_cache ? "hit" : "miss" } : status;
}

/** Named status for a request that did not return its answer. */
export function statusFromFailure(source: SourceName, failure: HttpFailure): SourceStatus {
  const retry = { retry_after_s: failure.retry_after_s, http_status: failure.status };
  switch (failure.kind) {
    case "timeout":
      return state(source, "timeout", failure.message, retry);
    case "network":
      return state(source, "network_error", failure.message, retry);
    case "too_large":
      return state(source, "invalid_response", failure.message, retry);
    case "rate_limited":
      return state(source, "rate_limited", failure.message, retry);
    case "http_error":
      break;
  }
  const status = failure.status ?? 0;
  if (status === 400 || status === 422) {
    return state(source, "invalid_query", `${source} rejected the request: ${providerMessage(failure).slice(0, 260)}`, retry);
  }
  if (status === 401) return state(source, "auth_error", `${source} rejected the credentials`, retry);
  if (status === 403) {
    const notActivated = source === "openalex" && /key_not_activated/iu.test(failure.excerpt);
    return state(source, notActivated ? "auth_error" : "forbidden", `${source} refused the request: ${providerMessage(failure).slice(0, 260) || "HTTP 403"}`, retry);
  }
  if (status === 404) return state(source, "not_found", `${source} has no record for this identifier`, retry);
  if (status === 429) return state(source, "rate_limited", failure.message, retry);
  return state(source, "http_error", failure.message, retry);
}

/** `to` must not be before `from`; both must be plausible years. Returns an error sentence or null. */
export function checkYearRange(from: number | undefined, to: number | undefined): string | null {
  for (const year of [from, to]) {
    if (year !== undefined && !(Number.isInteger(year) && year >= 1000 && year <= 3000)) return "years must be integers between 1000 and 3000";
  }
  if (from !== undefined && to !== undefined && to < from) return "year_to must not be before year_from";
  return null;
}
