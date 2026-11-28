/**
 * arXiv (https://export.arxiv.org/api/query): supplementary source for preprints, version lists and
 * exact phrase counts. Facts used here were verified against the official API pages on 2026-11-27
 * and again on 2026-11-28 (arXiv API Terms of Use and user manual): no key; the Terms of Use ask for
 * "no more than one request every three seconds, and limit requests to a single connection at a time",
 * results should be cached, the metadata is CC0, and a rejected query comes back as one error entry.
 * The Atom feed is parsed without an XML library: the feed shape is small and stable, and an unknown
 * shape is reported instead of guessed.
 */

import { arxivAbsUrl, arxivDoi, normalizeDoi, parseArxivRef, yearOf } from "../ids.js";
import type { HttpResult } from "../http.js";
import { fromHttp, ok, state, statusFromFailure, type PageSpec, type ProviderContext, type ProviderResult, type QuerySpec } from "../provider.js";
import { extractResources } from "../resources.js";
import type { OaSource, SourceStatus, WorkRecord } from "../types.js";

/** per-year counts need one request per year at three seconds each; longer ranges get the total only */
export const MAX_YEAR_REQUESTS = 6;
export const ARXIV_COVERAGE =
  "arXiv: preprints submitted to arXiv (physics, mathematics, computer science, statistics, electrical engineering and more); preprints are not peer-reviewed publications; one submission counts once whatever its number of versions; arXiv has no citation counts";

const FIELD_PREFIX = /^(ti|abs|all|au|at|cat|co|rn|jr|id|help|pdf|doi)\s*:/iu;
const MAX_RESULTS = 100;

function decodeEntities(value: string): string {
  return (
    value
      // real tags first; "&lt;…" decoded below is text (a title may quote "<with>"), not a tag
      .replace(/<[^>]+>/gu, "")
      .replace(/&#x([0-9a-f]+);/giu, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
      .replace(/&#(\d+);/gu, (_, dec: string) => String.fromCodePoint(Number(dec)))
      .replace(/&lt;/gu, "<")
      .replace(/&gt;/gu, ">")
      .replace(/&quot;/gu, '"')
      .replace(/&apos;/gu, "'")
      .replace(/&nbsp;/gu, " ")
      .replace(/&amp;/gu, "&")
      .replace(/\s+/gu, " ")
      .trim()
  );
}

// Names are fixed here (id, title, summary, arxiv:doi, …), so they need no escaping: ":" is not a
// regular-expression metacharacter, and an escaped colon ("\:") is invalid in a unicode-mode pattern.
function tag(xml: string, name: string): string | null {
  const match = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "u").exec(xml);
  return match ? decodeEntities(match[1]!) : null;
}

/** `href` of the entry's PDF link, whatever the order of its attributes */
function pdfLink(chunk: string): string | null {
  const linkTag = [...chunk.matchAll(/<link\b[^>]*>/gu)].map((m) => m[0]).find((t) => /type="application\/pdf"/u.test(t));
  const href = linkTag ? /\bhref="([^"]+)"/u.exec(linkTag) : null;
  return href ? decodeEntities(href[1]!) : null;
}

export interface ArxivEntry {
  id: string;
  version: number | null;
  title: string;
  summary: string | null;
  published: string | null;
  updated: string | null;
  authors: string[];
  categories: string[];
  comment: string | null;
  journal_ref: string | null;
  doi: string | null;
  pdf_url: string | null;
}

export interface ArxivFeed {
  total: number | null;
  entries: ArxivEntry[];
  error: string | null;
}

/** Parses one Atom feed; a feed that carries an error entry is reported as such. */
export function parseFeed(xml: string): ArxivFeed {
  // arXiv states the namespace on the element itself ("<opensearch:totalResults xmlns:opensearch=…>")
  const total = /<opensearch:totalResults[^>]*>(\d+)</u.exec(xml);
  const entries: ArxivEntry[] = [];
  let error: string | null = null;
  for (const chunk of xml.match(/<entry>[\s\S]*?<\/entry>/gu) ?? []) {
    const idUrl = tag(chunk, "id") ?? "";
    // arXiv answers a rejected query with one entry whose id is "http://arxiv.org/api/errors" (at
    // times with a "#…" fragment naming the reason)
    if (idUrl.includes("arxiv.org/api/errors")) {
      error = tag(chunk, "summary") ?? "arXiv reported an error";
      continue;
    }
    const ref = parseArxivRef(idUrl);
    const pdf = pdfLink(chunk);
    entries.push({
      id: ref?.id ?? idUrl.replace(/^https?:\/\/arxiv\.org\/abs\//u, ""),
      version: ref?.version ?? null,
      title: tag(chunk, "title") ?? "",
      summary: tag(chunk, "summary"),
      published: tag(chunk, "published"),
      updated: tag(chunk, "updated"),
      authors: [...chunk.matchAll(/<author>\s*<name>([\s\S]*?)<\/name>/gu)].map((m) => decodeEntities(m[1]!)),
      categories: [...chunk.matchAll(/<category\s+term="([^"]+)"/gu)].map((m) => decodeEntities(m[1]!)),
      comment: tag(chunk, "arxiv:comment"),
      journal_ref: tag(chunk, "arxiv:journal_ref"),
      doi: normalizeDoi(tag(chunk, "arxiv:doi") ?? ""),
      pdf_url: pdf,
    });
  }
  return { total: total ? Number(total[1]) : null, entries, error };
}

function toRecord(entry: ArxivEntry, rank: number | null): WorkRecord {
  const arxivDoiValue = arxivDoi(entry.id);
  const dois = [arxivDoiValue, ...(entry.doi ? [entry.doi] : [])];
  return {
    key: `arxiv:${entry.id}`,
    title: entry.title,
    year: yearOf(entry.published),
    date: entry.published ? entry.published.slice(0, 10) : null,
    type: "preprint",
    authors: entry.authors.map((name) => ({ name })),
    venue: entry.journal_ref,
    volume: null,
    issue: null,
    pages: null,
    publisher: "arXiv",
    doi: entry.doi,
    dois,
    arxiv_id: entry.id,
    arxiv_version: entry.version,
    openalex_id: null,
    abstract: entry.summary,
    keywords: [],
    language: null,
    cited_by_count: null,
    reference_count: null,
    is_retracted: null,
    oa: { is_oa: true, status: "preprint" },
    oa_sources: [
      {
        url: arxivAbsUrl(entry.id, entry.version),
        pdf_url: entry.pdf_url ?? arxivAbsUrl(entry.id, entry.version).replace("/abs/", "/pdf/"),
        license: null,
        version: "submittedVersion",
        host: "arxiv.org",
        source: "arxiv",
      },
    ],
    declared_licenses: [],
    resources: extractResources([
      ...(entry.summary ? [{ text: entry.summary, declared_in: "abstract" as const }] : []),
      ...(entry.comment ? [{ text: entry.comment, declared_in: "comment" as const }] : []),
    ]),
    landing_url: arxivAbsUrl(entry.id, entry.version),
    rank,
    score: null,
    source: { source: "arxiv", id: `${entry.id}${entry.version ? `v${entry.version}` : ""}`, url: arxivAbsUrl(entry.id, entry.version), raw_type: "preprint" },
    extra: {
      ...(entry.categories.length > 0 ? { arxiv_categories: entry.categories } : {}),
      ...(entry.comment ? { comment: [entry.comment] } : {}),
      ...(entry.updated ? { updated: [entry.updated] } : {}),
    },
  };
}

/** The part of the query that is independent of years. */
function textPart(spec: QuerySpec, notes: string[]): string | null {
  const raw = spec.text?.trim();
  if (!raw) return null;
  if (FIELD_PREFIX.test(raw)) {
    notes.push("the query was sent to arXiv unchanged because it starts with a field prefix (ti:, abs:, all:, au:, cat:, …)");
    return raw;
  }
  const field = spec.searchIn === "title" ? "ti" : "all";
  if (spec.searchIn === "fulltext") notes.push("arXiv has no full-text search: the query ran over all metadata fields (all:)");
  if (spec.match === "boolean") {
    notes.push("boolean mode: the query was sent to arXiv as written (use AND / OR / NOT and field prefixes)");
    return raw;
  }
  if (spec.match === "phrase") {
    const phrase = raw.replace(/"/gu, "").trim();
    return spec.searchIn === "default" ? `abs:"${phrase}" OR ti:"${phrase}"` : `${field}:"${phrase}"`;
  }
  const words = raw.split(/\s+/u).filter((w) => /^[^\s"()]+$/u.test(w) && !/^AND$/iu.test(w) && !/^OR$/iu.test(w) && !/^NOT$/iu.test(w));
  if (words.length === 0) return null;
  const each = words.map((w) => `${field === "ti" ? "ti" : "abs"}:${w}`).join(" AND ");
  return spec.searchIn === "default" ? `((${each}) OR (${words.map((w) => `ti:${w}`).join(" AND ")}))` : each;
}

function venuePart(spec: QuerySpec, notes: string[]): string | null {
  if (!spec.venue) return null;
  if (/^10\.\d{4,9}\//u.test(spec.venue)) return null;
  notes.push("venue applied to arXiv's journal-reference field, which most preprints leave empty");
  return `jr:"${spec.venue.replace(/"/gu, "")}"`;
}

function datePart(from: number | undefined, to: number | undefined): string | null {
  if (from === undefined && to === undefined) return null;
  return `submittedDate:[${from ?? 199107010000}01010000 TO ${to ?? 2100}12312359]`;
}

export interface ArxivList {
  total: number | null;
  records: WorkRecord[];
  page: number;
  next_page: number | null;
  query_as_run: string;
  notes: string[];
}

export class ArxivProvider {
  constructor(private readonly ctx: ProviderContext) {}

  private url(query: string, start: number, max: number, sortBy: "relevance" | "submittedDate"): string {
    const base = this.ctx.cfg.baseUrls.arxiv;
    const params = `search_query=${encodeURIComponent(query)}&start=${start}&max_results=${max}&sortBy=${sortBy}&sortOrder=descending`;
    return `${base}${base.includes("?") ? "&" : "?"}${params}`;
  }

  async search(spec: QuerySpec, page: PageSpec): Promise<ProviderResult<ArxivList>> {
    const notes: string[] = [];
    const text = textPart(spec, notes);
    const venue = venuePart(spec, notes);
    if (!text && !venue) return { status: state("arxiv", "not_covered", "give a query or a venue"), data: null };
    if ((spec.types?.length ?? 0) > 0) notes.push("arXiv has no document types (only subject categories); types not applied");
    if (spec.oaOnly) notes.push("every arXiv preprint is open to read; oa_only changes nothing here");
    if (page.sort === "cited") notes.push("arXiv has no citation counts: sorted by relevance instead");
    if (spec.yearFrom !== undefined || spec.yearTo !== undefined) notes.push("years are applied to the submission date (first version), not to the publication date of a journal version");
    const parts = [text, venue].filter((x): x is string => x !== null);
    const date = datePart(spec.yearFrom, spec.yearTo);
    const query = date ? `(${parts.join(" AND ")}) AND ${date}` : parts.join(" AND ");
    const perPage = Math.min(page.perPage, MAX_RESULTS);
    const url = this.url(query, (page.page - 1) * perPage, perPage, page.sort === "newest" ? "submittedDate" : "relevance");
    const result = await this.ctx.http.get("arxiv", url, { ttlS: 6 * 3600, accept: "application/atom+xml" });
    if (!result.ok) return { status: statusFromFailure("arxiv", result), data: null };
    const feed = parseFeed(result.body);
    if (feed.error !== null) return { status: state("arxiv", "invalid_query", `arXiv rejected the query: ${feed.error}`), data: null };
    if (feed.total === null && feed.entries.length === 0) return { status: state("arxiv", "invalid_response", "arXiv returned a feed without a result count"), data: null };
    const start = (page.page - 1) * perPage;
    const next = feed.total !== null && start + feed.entries.length < feed.total && start + feed.entries.length < 30_000 ? page.page + 1 : null;
    return {
      status: fromHttp(ok("arxiv", feed.entries.length === 0 ? { status: "no_results" } : {}), result),
      data: { total: feed.total, records: feed.entries.map((e, i) => toRecord(e, start + i + 1)), page: page.page, next_page: next, query_as_run: query, notes },
    };
  }

  /** Total and (for short ranges) per-year counts; each year is one request, at least three seconds apart. */
  async countByYear(spec: QuerySpec, yearFrom: number, yearTo: number): Promise<ProviderResult<{ total: number | null; by_year: Map<number, number> | null; years_not_counted: number; method: string; query_as_run: string }>> {
    const notes: string[] = [];
    const text = textPart(spec, notes);
    const venue = venuePart(spec, notes);
    if (!text && !venue) return { status: state("arxiv", "not_covered", "give a query or a venue"), data: null };
    const parts = [text, venue].filter((x): x is string => x !== null).join(" AND ");
    let requests = 0;
    let cached = 0;
    const totalOf = async (from: number | undefined, to: number | undefined): Promise<number | SourceStatus> => {
      const date = datePart(from, to);
      const query = date ? `(${parts}) AND ${date}` : parts;
      const result = await this.ctx.http.get("arxiv", this.url(query, 0, 1, "submittedDate"), { ttlS: 6 * 3600, accept: "application/atom+xml" });
      if (!result.ok) return statusFromFailure("arxiv", result);
      requests += 1;
      if (result.from_cache) cached += 1;
      const feed = parseFeed(result.body);
      if (feed.error !== null) return state("arxiv", "invalid_query", `arXiv rejected the query: ${feed.error}`);
      if (feed.total === null) return state("arxiv", "invalid_response", "arXiv returned a feed without a result count");
      return feed.total;
    };
    // "hit" only when every request of this call was answered from the cache
    const status = (): SourceStatus => ok("arxiv", { cache: requests > 0 && cached === requests ? "hit" : "miss" });
    const years: number[] = [];
    for (let y = yearFrom; y <= yearTo; y += 1) years.push(y);
    const total = await totalOf(yearFrom, yearTo);
    if (typeof total !== "number") return { status: total, data: null };
    if (years.length > MAX_YEAR_REQUESTS) {
      return {
        status: status(),
        data: { total, by_year: null, years_not_counted: years.length, method: "one request for the whole range (per-year counts need one request per year and arXiv allows one request every three seconds; narrow the range to at most six years for them)", query_as_run: parts },
      };
    }
    const byYear = new Map<number, number>();
    for (const year of years) {
      const count = await totalOf(year, year);
      if (typeof count !== "number") return { status: count, data: null };
      byYear.set(year, count);
    }
    return { status: status(), data: { total, by_year: byYear, years_not_counted: 0, method: "one request for the range and one per year, totalResults of the feed", query_as_run: parts } };
  }

  /** The versions of one submission (v1 … latest) with their dates; two requests. */
  async versions(arxivId: string): Promise<ProviderResult<{ latest: number | null; versions: Array<{ version: number | null; updated: string | null; published: string | null; id: string }> }>> {
    const base = this.ctx.cfg.baseUrls.arxiv;
    const first = await this.ctx.http.get("arxiv", `${base}${base.includes("?") ? "&" : "?"}id_list=${encodeURIComponent(arxivId)}&max_results=1`, { ttlS: 24 * 3600, accept: "application/atom+xml" });
    if (!first.ok) return { status: statusFromFailure("arxiv", first), data: null };
    const feed = parseFeed(first.body);
    if (feed.error !== null) return { status: state("arxiv", "invalid_query", `arXiv rejected the id: ${feed.error}`), data: null };
    const latest = feed.entries[0];
    if (!latest) return { status: state("arxiv", "not_found", `arXiv has no submission ${arxivId}`), data: null };
    const n = latest.version ?? 1;
    if (n === 1) return { status: fromHttp(ok("arxiv"), first), data: { latest: 1, versions: [{ version: latest.version, updated: latest.updated, published: latest.published, id: latest.id }] } };
    const list = Array.from({ length: Math.min(n, 60) }, (_, i) => `${arxivId}v${i + 1}`).join(",");
    const all = await this.ctx.http.get("arxiv", `${base}${base.includes("?") ? "&" : "?"}id_list=${encodeURIComponent(list)}&max_results=${Math.min(n, 60)}`, { ttlS: 24 * 3600, accept: "application/atom+xml" });
    if (!all.ok) return { status: statusFromFailure("arxiv", all), data: null };
    const second = parseFeed(all.body);
    const versions = second.entries.map((e) => ({ version: e.version, updated: e.updated, published: e.published, id: e.id })).sort((a, b) => (a.version ?? 0) - (b.version ?? 0));
    const status = fromHttp(ok("arxiv", versions.length < n ? { message: `arXiv returned ${versions.length} of ${n} versions` } : {}), all);
    // two requests were made: the answer is a cache hit only if both of them were
    if (status.cache === "hit" && !first.from_cache) status.cache = "miss";
    return { status, data: { latest: n, versions } };
  }

  /** One submission by id (optionally a fixed version, e.g. "1602.00763v2"). */
  async byId(arxivId: string, version: number | null): Promise<ProviderResult<WorkRecord>> {
    const base = this.ctx.cfg.baseUrls.arxiv;
    const ref = `${arxivId}${version ? `v${version}` : ""}`;
    const result = await this.ctx.http.get("arxiv", `${base}${base.includes("?") ? "&" : "?"}id_list=${encodeURIComponent(ref)}&max_results=1`, { ttlS: 24 * 3600, accept: "application/atom+xml" });
    if (!result.ok) return { status: statusFromFailure("arxiv", result), data: null };
    const feed = parseFeed(result.body);
    if (feed.error !== null) return { status: state("arxiv", "invalid_query", `arXiv rejected the id: ${feed.error}`), data: null };
    const entry = feed.entries[0];
    if (!entry) return { status: state("arxiv", "not_found", `arXiv has no submission ${ref}`), data: null };
    return { status: fromHttp(ok("arxiv"), result), data: toRecord(entry, null) };
  }
}
