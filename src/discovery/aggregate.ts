/**
 * The operations behind the discovery tools: discover, count, trace, resolve and download. Each one asks the
 * enabled providers, keeps every provider's own status, merges the records that describe the same paper,
 * and returns one JSON object that says what was asked, what came back and what it means.
 *
 * Nothing here reads the local PDF library. The only data that leaves the machine is what the caller
 * passes in: the query text and identifiers. The only thing written locally is an open-access PDF that
 * the caller explicitly asked for, into the directory the user named for it.
 */

import { appendFile } from "node:fs/promises";
import { join } from "node:path";

import { ResponseCache } from "./cache.js";
import type { DiscoveryConfig } from "./config.js";
import { DOWNLOAD_TIMEOUT_MS, PdfDownloader, paperFileName, provenancePath, type Attempt, type DownloadEnv } from "./download.js";
import { HttpGateway, type HttpEnv } from "./http.js";
import { arxivAbsUrl, doiUrl, parseRef, titleKey, type ParsedRef } from "./ids.js";
import { mergeRecords } from "./merge.js";
import { checkYearRange, type MatchMode, type ProviderContext, type QuerySpec, type SearchIn, type SortMode } from "./provider.js";
import { ArxivProvider, ARXIV_COVERAGE } from "./providers/arxiv.js";
import { CrossrefProvider, CROSSREF_COVERAGE } from "./providers/crossref.js";
import { OpenAlexProvider, OPENALEX_COVERAGE } from "./providers/openalex.js";
import type { MergedWork, OaSource, ProviderState, SourceName, SourceStatus, WorkRecord } from "./types.js";

type Structured = Record<string, unknown>;

export const SOURCE_LABEL: Record<SourceName, string> = { openalex: "OpenAlex", crossref: "Crossref", arxiv: "arXiv" };
const FAILURES: ReadonlySet<ProviderState> = new Set<ProviderState>(["http_error", "rate_limited", "timeout", "network_error", "forbidden", "auth_error", "invalid_response", "invalid_query"]);
const MAX_PER_SOURCE = 25;
const DEFAULT_PER_SOURCE = 5;
const MAX_RANGE_YEARS = 50;
const DEFAULT_RANGE_YEARS = 10;
const DEFAULT_CITED_PAGE = 25;
const MAX_CITED_PAGE = 50;

export const RESOURCES_NOTE =
  "resources are links the paper itself states (in its abstract or arXiv comment); they are registered, not checked: a GitHub link does not mean the code is released, complete or open source, and weights, data, licences and reproduction conditions must be verified by visiting the repository";
export const OA_NOTE =
  "oa_sources are places where the source declares a lawful open-access copy (publisher OA, repository, arXiv); nothing is downloaded by this call and the licence shown is the one the source declares";
export const PRIVACY_NOTE = "only the query text and identifiers of this call were sent to the sources; nothing was read from the local PDF library";
export const SCOPE_NOTE =
  "results and totals are what these databases index for this query, not the whole literature of a field: coverage, indexing delays and the wording of the query change every list, and papers without a DOI or arXiv id (including most Chinese-language journals indexed only by CNKI) are largely absent; total is \"unknown\" when a source states none";
export const METADATA_NOTE =
  "a record is metadata stated by a source (kind, identifiers, dates, licences are as declared and unverified against the paper itself): it is not the full text, nothing was read, and nothing here says whether the work is correct, important or novel";
export const POSSIBLE_SAME_WORK_NOTE =
  "possible_same_work names another result with the same title, year and first author that no identifier links to this one (for example a preprint and its published version): probably the same paper, to be checked; records are joined only when a source states the link";
/** Said when `match: "phrase"` (the default) found nothing at a source: a real agent types a topic in its own words. */
export const PHRASE_NOTE =
  'match "phrase" asked for these words next to each other, in this order: a source that answers no_results may still hold papers with the same words in another order or with other wording (a fuzzy text match of another source does not fill that gap); for a topic in your own words ask again with "match": "words"';
export const PHRASE_COUNT_NOTE =
  'match "phrase" counted only records with these words next to each other, in this order: 0 means no record of that source has this exact wording, not that the source has nothing on the topic; "match": "words" or another wording gives another count';
export const COUNT_LIMITATIONS = [
  "These are the records that each database indexes for this query, not the true number of publications in the field: coverage, indexing delays and the query wording change every count.",
  "The current year is incomplete.",
  "A different wording, phrase or synonym list gives a different count; the query exactly as run is shown per source.",
  "Databases overlap and have gaps: Chinese-language journals indexed only by CNKI are largely absent from OpenAlex, Crossref and arXiv; arXiv holds preprints only.",
];
export const DOWNLOAD_NOTE =
  "the file comes from an address that a source declares as an open-access copy of this paper (arXiv, a repository, or a publisher copy under an open licence); nothing is taken from a site that does not declare the paper open, and a site that refuses the request is reported, not circumvented";

/** What the host does with a saved PDF: rescan the library and parse that one file. */
export interface IngestReport {
  indexed: boolean;
  paper_id: string | null;
  rel_paths?: string[];
  index_status?: "ok" | "partial" | "failed";
  page_count?: number;
  message?: string;
}
export type Ingest = (absolutePath: string) => Promise<IngestReport>;

export interface DiscoveryDeps {
  cfg: DiscoveryConfig;
  httpEnv?: HttpEnv;
  downloadEnv?: DownloadEnv;
  cache?: ResponseCache | null;
  /** makes a downloaded PDF searchable; null = the server has no library to add it to */
  ingest?: Ingest | null;
  now?: () => Date;
}

export interface DiscoverArgs {
  query?: string;
  sources?: SourceName[];
  match?: MatchMode;
  searchIn?: SearchIn;
  yearFrom?: number;
  yearTo?: number;
  types?: string[];
  venue?: string;
  oaOnly?: boolean;
  sort?: SortMode;
  limitPerSource?: number;
  page?: number;
  withAbstract?: boolean;
}

export interface CountArgs {
  query?: string;
  sources?: SourceName[];
  match?: MatchMode;
  searchIn?: SearchIn;
  yearFrom?: number;
  yearTo?: number;
  types?: string[];
  venue?: string;
  oaOnly?: boolean;
}

export interface TraceArgs {
  id: string;
  direction: "references" | "citing";
  sources?: SourceName[];
  page?: number;
  perPage?: number;
  sort?: SortMode;
  includeUnmatched?: boolean;
}

export interface ResolveArgs {
  id?: string;
  title?: string;
  sources?: SourceName[];
}

export interface DownloadArgs {
  id: string;
  sources?: SourceName[];
  /** try the copies on a host whose name contains this text first (e.g. "arxiv.org") */
  preferHost?: string;
}

export interface Discovery {
  discover(args: DiscoverArgs): Promise<Structured>;
  count(args: CountArgs): Promise<Structured>;
  trace(args: TraceArgs): Promise<Structured>;
  resolve(args: ResolveArgs): Promise<Structured>;
  download(args: DownloadArgs): Promise<Structured>;
  /** providers that can answer */
  sources: SourceName[];
}

export function enabledSources(cfg: DiscoveryConfig): SourceName[] {
  return [...cfg.network];
}

export const isArxivDoi = (doi: string): boolean => /^10\.48550\//iu.test(doi);

function invalid(message: string): Structured {
  return { status: "failed", error: "invalid_arguments", message, sources: [] };
}

function statusOut(status: SourceStatus, extra: Structured = {}): Structured {
  const out: Structured = { source: status.source, status: status.status };
  if (status.message !== undefined) out.message = status.message;
  if (status.retry_after_s !== undefined && status.retry_after_s !== null) out.retry_after_s = status.retry_after_s;
  if (status.http_status !== undefined && status.http_status !== null) out.http_status = status.http_status;
  if (status.cache !== undefined) out.cache = status.cache;
  return { ...out, ...extra };
}

/** `ok`, or `not_found` when every source looked and found nothing, or partial / failed. */
function overall(statuses: SourceStatus[]): "ok" | "not_found" | "partial" | "failed" {
  if (statuses.length > 0 && statuses.every((s) => s.status === "not_found")) return "not_found";
  const failed = statuses.filter((s) => FAILURES.has(s.status));
  if (failed.length === 0) return "ok";
  return statuses.every((s) => FAILURES.has(s.status)) ? "failed" : "partial";
}

function fullTextState(record: WorkRecord): "declared_open" | "declared_closed" | "unknown" {
  if (record.oa.is_oa === true || record.oa_sources.length > 0) return "declared_open";
  if (record.oa.is_oa === false) return "declared_closed";
  return "unknown";
}

/** preprint / published / unknown, from the type the source states; nothing is inferred beyond that */
export function kindOf(record: WorkRecord): "preprint" | "published" | "unknown" {
  const type = (record.type ?? "").toLowerCase();
  if (type === "preprint" || type === "posted-content") return "preprint";
  if (type !== "" && type !== "other" && type !== "unknown") return "published";
  return record.source.source === "arxiv" ? "preprint" : "unknown";
}

/** how precise the stated date is: a day, a month or only a year */
export function datePrecision(date: string | null): "day" | "month" | "year" | null {
  if (date === null) return null;
  return date.length >= 10 ? "day" : date.length >= 7 ? "month" : "year";
}

/** The public shape of one paper (after merging). `abstract` appears only when asked for. */
export function recordOut(merged: MergedWork, withAbstract: boolean): Structured {
  const r = merged.record;
  const out: Structured = {
    title: r.title,
    kind: kindOf(r),
    year: r.year,
    date: r.date,
    date_precision: datePrecision(r.date),
    type: r.type,
    venue: r.venue,
    authors: r.authors.slice(0, 10).map((a) => a.name),
    authors_truncated: r.authors.length > 10 ? true : undefined,
    doi: r.doi,
    dois: merged.dois.length > 1 ? merged.dois : undefined,
    arxiv_id: merged.arxiv_id,
    arxiv_version: merged.arxiv_version,
    openalex_id: merged.openalex_id,
    url: r.landing_url,
    cited_by_count: r.cited_by_count,
    is_retracted: r.is_retracted === true ? true : undefined,
    full_text: fullTextState(r),
    oa_sources: merged.oa_sources.length > 0 ? merged.oa_sources.map(copyOut) : undefined,
    resources: r.resources.length > 0 ? r.resources : undefined,
    keywords: r.keywords.length > 0 ? r.keywords.slice(0, 12) : undefined,
    sources: merged.sources,
    match_basis: merged.match_basis,
    possible_same_work: merged.possible_same_work.length > 0 ? merged.possible_same_work : undefined,
  };
  for (const key of ["volume", "issue", "pages", "publisher", "reference_count", "language"] as const) {
    const value = r[key];
    if (value !== null && value !== undefined) out[key] = value;
  }
  if (withAbstract && r.abstract !== null) out.abstract = r.abstract;
  return out;
}

/** relevance order across sources: rank 1 of every source, then rank 2, … */
function interleave(lists: WorkRecord[][]): WorkRecord[] {
  const out: WorkRecord[] = [];
  const longest = Math.max(0, ...lists.map((l) => l.length));
  for (let rank = 0; rank < longest; rank += 1) for (const list of lists) if (list[rank] !== undefined) out.push(list[rank]!);
  return out;
}

const byDateDesc = (a: MergedWork, b: MergedWork): number => (b.record.date ?? String(b.record.year ?? "")).localeCompare(a.record.date ?? String(a.record.year ?? ""));
const byCitedDesc = (a: MergedWork, b: MergedWork): number => (b.record.cited_by_count ?? -1) - (a.record.cited_by_count ?? -1);

/** the address that serves the PDF itself, when the source gives one */
function directUrlOf(copy: OaSource): string | null {
  if (copy.pdf_url !== null) return copy.pdf_url;
  return copy.url !== null && /\.pdf(?:$|[?#])/iu.test(copy.url) ? copy.url : null;
}

/** known-friendly hosts first; among them the published version, then the accepted and the submitted one */
const FRIENDLY_HOSTS: Array<[RegExp, number]> = [[/(^|\.)arxiv\.org$/u, 0], [/(^|\.)(?:nlm\.nih\.gov|europepmc\.org)$/u, 1]];
const VERSION_RANK: Record<string, number> = { publishedVersion: 0, acceptedVersion: 1, submittedVersion: 2 };

function copyRank(copy: OaSource, prefer: string | undefined): number[] {
  const host = (copy.host ?? "").toLowerCase();
  const preferred = prefer !== undefined && prefer !== "" && host.includes(prefer) ? 0 : 1;
  const friendly = FRIENDLY_HOSTS.find(([pattern]) => pattern.test(host))?.[1] ?? 2;
  return [preferred, VERSION_RANK[copy.version ?? ""] ?? 3, friendly];
}

function compareRanks(a: number[], b: number[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** one declared open-access copy as reported; a licence or version the source does not state is the string "unknown" */
const copyOut = (copy: OaSource): Structured => ({
  host: copy.host,
  url: copy.url,
  pdf_url: copy.pdf_url,
  license: copy.license ?? "unknown",
  version: copy.version ?? "unknown",
  declared_by: copy.source,
  direct_pdf: directUrlOf(copy) !== null,
});

const attemptOut = (attempt: Attempt): Structured => {
  const out: Structured = { url: attempt.url, host: attempt.host, status: attempt.status, http_status: attempt.http_status };
  if (attempt.message !== undefined) out.message = attempt.message;
  if (attempt.via !== undefined) out.redirects_followed = attempt.via.length;
  return out;
};

const idOut = (ref: ParsedRef, asGiven: string | undefined, openalexId: string | null): Structured => ({
  as_given: asGiven ?? null,
  kind: ref.kind,
  doi: ref.doi,
  arxiv_id: ref.arxiv?.id ?? null,
  openalex_id: ref.openalex ?? openalexId,
});

interface ArxivVersion {
  version: number | null;
  published: string | null;
  updated: string | null;
}

/** what the providers hold about one paper */
interface Collected {
  records: WorkRecord[];
  statuses: SourceStatus[];
  sourceOut: Structured[];
  arxivVersions: ArxivVersion[] | null;
}

export function createDiscovery(deps: DiscoveryDeps): Discovery {
  const { cfg } = deps;
  const now = deps.now ?? (() => new Date());
  const cache = deps.cache === undefined ? (cfg.cacheDir !== null ? new ResponseCache(cfg.cacheDir, () => now().getTime()) : null) : deps.cache;
  const http = new HttpGateway(cfg, cache, deps.httpEnv ?? {});
  const ctx: ProviderContext = { http, cfg, now };
  const openalex: OpenAlexProvider | null = cfg.network.includes("openalex") ? new OpenAlexProvider(ctx) : null;
  const crossref: CrossrefProvider | null = cfg.network.includes("crossref") ? new CrossrefProvider(ctx) : null;
  const arxiv: ArxivProvider | null = cfg.network.includes("arxiv") ? new ArxivProvider(ctx) : null;
  // A download attempt has the limit of a download (120 s), never the shorter limit of a metadata request: in a
  // real client session a larger PDF arrived only in part within those 20 seconds. A longer metadata limit is kept.
  const downloader: PdfDownloader | null = cfg.downloadDir !== null ? new PdfDownloader(Math.max(cfg.timeoutMs, DOWNLOAD_TIMEOUT_MS), deps.downloadEnv ?? {}) : null;
  const sources = enabledSources(cfg);

  /** sources to ask: the requested ones that are enabled, else all enabled ones */
  function asked(requested: SourceName[] | undefined): SourceName[] {
    return requested && requested.length > 0 ? [...new Set(requested)].filter((s) => sources.includes(s)) : [...sources];
  }

  function disabled(requested: SourceName[] | undefined): Structured[] {
    if (!requested) return [];
    return [...new Set(requested)].filter((s) => !sources.includes(s)).map((source) => ({ source, status: "disabled", message: `${source} is off (add it to X_LIT_DISCOVERY)` }));
  }

  const queryOut = (args: DiscoverArgs & CountArgs, yearFrom: number | undefined, yearTo: number | undefined): Structured => ({
    text: args.query?.trim() || null,
    match: args.match ?? "phrase",
    search_in: args.searchIn ?? "default",
    year_from: yearFrom ?? null,
    year_to: yearTo ?? null,
    types: args.types ?? null,
    venue: args.venue?.trim() || null,
    oa_only: args.oaOnly === true,
  });

  const specOf = (args: DiscoverArgs & CountArgs, yearFrom?: number, yearTo?: number): QuerySpec => ({
    text: args.query?.trim() || undefined,
    match: args.match ?? "phrase",
    searchIn: args.searchIn ?? "default",
    yearFrom: yearFrom ?? args.yearFrom,
    yearTo: yearTo ?? args.yearTo,
    types: args.types,
    venue: args.venue?.trim() || undefined,
    oaOnly: args.oaOnly ?? false,
  });

  async function discover(args: DiscoverArgs): Promise<Structured> {
    const yearError = checkYearRange(args.yearFrom, args.yearTo);
    if (yearError) return invalid(yearError);
    if (!args.query?.trim() && !args.venue?.trim()) return invalid("give a query or a venue");
    const spec = specOf(args);
    const sort: SortMode = args.sort ?? "relevance";
    const page = args.page ?? 1;
    const perPage = Math.min(Math.max(args.limitPerSource ?? DEFAULT_PER_SOURCE, 1), MAX_PER_SOURCE);
    const withAbstract = args.withAbstract ?? true;
    const wanted = asked(args.sources);
    const pageSpec = { page, perPage, sort };

    const [oa, ax, cr] = await Promise.all([
      openalex !== null && wanted.includes("openalex") ? openalex.search(spec, pageSpec) : Promise.resolve(null),
      arxiv !== null && wanted.includes("arxiv") ? arxiv.search(spec, pageSpec) : Promise.resolve(null),
      crossref !== null && wanted.includes("crossref") ? crossref.search(spec, pageSpec) : Promise.resolve(null),
    ]);

    const statuses: SourceStatus[] = [];
    const sourceOut: Structured[] = [];
    const bySource: Record<string, number> = {};
    let hasNext = false;
    const lists: WorkRecord[][] = [];
    const add = (name: SourceName, result: ProviderList, extra: Structured = {}): void => {
      statuses.push(result.status);
      if (result.data === null) {
        sourceOut.push(statusOut(result.status));
        return;
      }
      bySource[name] = result.data.records.length;
      lists.push(result.data.records);
      if (result.data.next_page !== null) hasNext = true;
      sourceOut.push(statusOut(result.status, { database: SOURCE_LABEL[name], total: result.data.total ?? "unknown", returned: result.data.records.length, next_page: result.data.next_page, query_as_run: result.data.query_as_run, notes: result.data.notes.length > 0 ? result.data.notes : undefined, ...extra }));
    };
    if (oa !== null) add("openalex", { status: oa.status, data: oa.data }, oa.data ? { budget: oa.data.budget, venue: oa.data.venue ?? undefined } : {});
    if (ax !== null) add("arxiv", { status: ax.status, data: ax.data });
    if (cr !== null) add("crossref", { status: cr.status, data: cr.data });
    sourceOut.push(...disabled(args.sources));

    const ordered = sort === "relevance" ? interleave(lists) : lists.flat();
    let merged = mergeRecords(ordered);
    if (sort === "cited") merged = [...merged].sort(byCitedDesc);
    if (sort === "newest") merged = [...merged].sort(byDateDesc);
    const state = overall(statuses);
    // a source without the phrase is an answer; the note says what was asked for, and only then (not for a failed source)
    const notes = [SCOPE_NOTE, METADATA_NOTE, PRIVACY_NOTE, RESOURCES_NOTE, OA_NOTE, POSSIBLE_SAME_WORK_NOTE];
    if (spec.match === "phrase" && statuses.some((s) => s.status === "no_results")) notes.push(PHRASE_NOTE);
    return {
      status: state === "ok" && merged.length === 0 ? "no_results" : state,
      query: queryOut(args, args.yearFrom, args.yearTo),
      sort,
      page,
      sources: sourceOut,
      returned: { merged: merged.length, by_source: bySource },
      /** at least one source has more results than this page asked for (limit_per_source); follow next_page */
      truncated: hasNext,
      results: merged.map((m) => recordOut(m, withAbstract)),
      next_page: hasNext ? page + 1 : null,
      notes,
      fetched_at: now().toISOString(),
    };
  }

  async function count(args: CountArgs): Promise<Structured> {
    const thisYear = now().getUTCFullYear();
    const yearTo = args.yearTo ?? (args.yearFrom !== undefined ? Math.max(args.yearFrom, thisYear) : thisYear);
    const yearFrom = args.yearFrom ?? yearTo - (DEFAULT_RANGE_YEARS - 1);
    const yearError = checkYearRange(yearFrom, yearTo);
    if (yearError) return invalid(yearError);
    if (yearTo - yearFrom + 1 > MAX_RANGE_YEARS) return invalid(`the range is too long: at most ${MAX_RANGE_YEARS} years`);
    if (!args.query?.trim() && !args.venue?.trim()) return invalid("give a query or a venue");
    const spec = specOf(args, yearFrom, yearTo);
    const wanted = asked(args.sources);
    const years: number[] = [];
    for (let y = yearFrom; y <= yearTo; y += 1) years.push(y);
    const fillYears = (map: Map<number, number>): Structured[] => years.map((year) => ({ year, count: map.get(year) ?? 0 }));

    const [oa, ax, cr] = await Promise.all([
      openalex !== null && wanted.includes("openalex") ? openalex.countByYear(spec) : Promise.resolve(null),
      arxiv !== null && wanted.includes("arxiv") ? arxiv.countByYear(spec, yearFrom, yearTo) : Promise.resolve(null),
      crossref !== null && wanted.includes("crossref") ? crossref.countByYear(spec, yearFrom, yearTo) : Promise.resolve(null),
    ]);

    const statuses: SourceStatus[] = [];
    const sourceOut: Structured[] = [];
    let someTotalZero = false;
    if (oa !== null) {
      statuses.push(oa.status);
      if (oa.data) {
        const sum = [...oa.data.by_year.values()].reduce((a, b) => a + b, 0);
        if (oa.data.total === 0) someTotalZero = true;
        sourceOut.push(statusOut(oa.status, { database: SOURCE_LABEL.openalex, coverage: OPENALEX_COVERAGE, query_as_run: oa.data.query_as_run, total_in_range: oa.data.total, by_year: fillYears(oa.data.by_year), by_year_sum: sum, without_year: Math.max(0, oa.data.total - sum), method: "group_by=publication_year in one request", approximate: false, cost: oa.data.budget, venue: oa.data.venue ?? undefined }));
      } else sourceOut.push(statusOut(oa.status));
    }
    if (ax !== null) {
      statuses.push(ax.status);
      if (ax.data) {
        const sum = ax.data.by_year ? [...ax.data.by_year.values()].reduce((a, b) => a + b, 0) : null;
        if (ax.data.total === 0) someTotalZero = true;
        sourceOut.push(statusOut(ax.status, { database: SOURCE_LABEL.arxiv, coverage: ARXIV_COVERAGE, query_as_run: ax.data.query_as_run, total_in_range: ax.data.total, by_year: ax.data.by_year ? fillYears(ax.data.by_year) : null, by_year_sum: sum, years_not_counted: ax.data.years_not_counted, method: ax.data.method, approximate: false, partial: ax.data.by_year === null ? true : undefined }));
      } else sourceOut.push(statusOut(ax.status));
    }
    if (cr !== null) {
      statuses.push(cr.status);
      if (cr.data) {
        const sum = [...cr.data.by_year.values()].reduce((a, b) => a + b, 0);
        if (cr.data.total === 0) someTotalZero = true;
        sourceOut.push(
          statusOut(cr.status, {
            database: SOURCE_LABEL.crossref,
            coverage: CROSSREF_COVERAGE,
            query_as_run: cr.data.query_as_run,
            total_in_range: cr.data.total ?? "unknown",
            by_year: fillYears(cr.data.by_year),
            by_year_sum: sum,
            method: cr.data.method,
            approximate: cr.data.approximate,
            caveat: cr.data.approximate ? "Crossref matched records that contain the query words in any order: this number is a loose upper bound, not a count of papers on the topic; for exact counts give a journal ISSN without a text query" : undefined,
          }),
        );
      } else sourceOut.push(statusOut(cr.status));
    }
    sourceOut.push(...disabled(args.sources));

    return {
      status: overall(statuses),
      query: queryOut(args, yearFrom, yearTo),
      counted_at: now().toISOString(),
      sources: sourceOut,
      dedupe: {
        rule: "each source counts its own records; counts from different sources are NOT summed (the same paper can be an OpenAlex work and an arXiv preprint)",
        openalex: "one work = one record; a preprint and its published article are one work only when the metadata links them",
        arxiv: "one submission = one record, whatever its number of versions",
        crossref: "one DOI = one record; version DOIs of a preprint count separately",
      },
      limitations: spec.match === "phrase" && someTotalZero ? [...COUNT_LIMITATIONS, PHRASE_COUNT_NOTE] : COUNT_LIMITATIONS,
      sources_asked: wanted,
    };
  }

  /** Asks the providers for one paper. `ref` is an identifier, or `title` when no identifier is known. */
  async function collect(ref: ParsedRef, title: string | undefined, wanted: SourceName[]): Promise<Collected> {
    const out: Collected = { records: [], statuses: [], sourceOut: [], arxivVersions: null };
    if (openalex !== null && wanted.includes("openalex")) {
      const res =
        ref.kind !== "unknown"
          ? await openalex.getWork({ doi: ref.doi, openalex: ref.openalex, arxiv: ref.arxiv?.id })
          : await openalex.search({ text: title, match: "phrase", searchIn: "title", oaOnly: false }, { page: 1, perPage: DEFAULT_PER_SOURCE, sort: "relevance" });
      out.statuses.push(res.status);
      if (res.data) out.records.push(...("records" in res.data ? res.data.records : [res.data.record]));
      out.sourceOut.push(statusOut(res.status));
    }
    if (arxiv !== null && wanted.includes("arxiv")) {
      if (ref.kind === "arxiv" && ref.arxiv) {
        const record = await arxiv.byId(ref.arxiv.id, ref.arxiv.version);
        out.statuses.push(record.status);
        if (record.data) out.records.push(record.data);
        out.sourceOut.push(statusOut(record.status));
        const versions = await arxiv.versions(ref.arxiv.id);
        if (versions.data) out.arxivVersions = versions.data.versions;
        if (versions.status.status !== "ok") {
          out.statuses.push(versions.status);
          out.sourceOut.push(statusOut(versions.status));
        }
      } else if (title) {
        const found = await arxiv.search({ text: title, match: "phrase", searchIn: "title", oaOnly: false }, { page: 1, perPage: DEFAULT_PER_SOURCE, sort: "relevance" });
        out.statuses.push(found.status);
        if (found.data) out.records.push(...found.data.records);
        out.sourceOut.push(statusOut(found.status));
      }
    }
    if (crossref !== null && wanted.includes("crossref")) {
      // the published DOI: given, or taken from the records collected above
      const known = ref.kind === "doi" ? ref.doi : (out.records.flatMap((r) => r.dois).find((d) => !isArxivDoi(d)) ?? null);
      if (known === null) {
        out.sourceOut.push({ source: "crossref", status: "not_covered", message: "no Crossref DOI is known for this paper (arXiv preprints are registered with DataCite)" });
      } else {
        const work = await crossref.getWork(known, false);
        out.statuses.push(work.status);
        if (work.data) out.records.push(work.data.record);
        out.sourceOut.push(statusOut(work.status));
      }
    }
    return out;
  }

  /** Whether a record is the very paper the identifier names. A title is not an identifier: for a title lookup this is never true. */
  function isExact(m: MergedWork, ref: ParsedRef): boolean {
    if (ref.kind === "arxiv") return m.arxiv_id === ref.arxiv?.id;
    if (ref.kind === "doi") return m.dois.includes(ref.doi ?? "");
    if (ref.kind === "openalex") return m.openalex_id === ref.openalex;
    return false;
  }

  interface Branch {
    status: SourceStatus;
    paper?: WorkRecord;
    extra?: Structured;
  }

  async function trace(args: TraceArgs): Promise<Structured> {
    const ref = parseRef(args.id);
    if (ref.kind === "unknown") return invalid("id must be a DOI, an arXiv id (with or without version) or an OpenAlex id");
    const wanted = (args.sources ?? (["openalex", "crossref"] as SourceName[])).filter((s) => cfg.network.includes(s));
    const page = args.page ?? 1;
    const perPage = Math.min(Math.max(args.perPage ?? DEFAULT_CITED_PAGE, 1), MAX_CITED_PAGE);
    const direction = args.direction;

    const openAlexBranch = async (): Promise<Branch | null> => {
      if (openalex === null || !wanted.includes("openalex")) return null;
      // the works the paper cites are part of the answer only for the "references" direction, so only then are they asked for
      const work = await openalex.getWork({ doi: ref.doi, openalex: ref.openalex, arxiv: ref.arxiv?.id }, direction === "references");
      if (!work.data) return { status: work.status };
      const record = work.data.record;
      const wId = record.openalex_id;
      if (wId === null) return { status: { source: "openalex", status: "invalid_response", message: "OpenAlex returned a work without an id" } };
      if (direction === "references") {
        const referenceIds = (Array.isArray(work.data.raw.referenced_works) ? (work.data.raw.referenced_works as unknown[]) : []).map((x) => (typeof x === "string" ? (x.split("/").pop() ?? "").toUpperCase() : "")).filter((x) => x !== "");
        const slice = referenceIds.slice((page - 1) * perPage, page * perPage);
        const [listed, printed] = await Promise.all([openalex.listByIds(slice), openalex.referenceList(wId)]);
        if (!listed.data) return { status: listed.status, paper: record };
        return {
          status: listed.status,
          paper: record,
          extra: {
            database: SOURCE_LABEL.openalex,
            total: referenceIds.length,
            returned: listed.data.length,
            page,
            next_page: page * perPage < referenceIds.length ? page + 1 : null,
            items: listed.data.map((r) => ({ title: r.title, year: r.year, doi: r.doi, arxiv_id: r.arxiv_id, openalex_id: r.openalex_id, cited_by_count: r.cited_by_count, url: r.landing_url })),
            printed_reference_list:
              printed.data !== null
                ? { lines: printed.data.lines, linked: printed.data.matched, unlinked: printed.data.unmatched.length, ...(args.includeUnmatched ? { unlinked_sample: printed.data.unmatched.slice(0, 100) } : {}) }
                : { status: printed.status },
          },
        };
      }
      const citing = await openalex.citing(wId, { page, perPage, sort: args.sort ?? "cited" });
      if (!citing.data) return { status: citing.status, paper: record };
      return {
        status: citing.status,
        paper: record,
        extra: {
          database: SOURCE_LABEL.openalex,
          total: citing.data.total,
          returned: citing.data.records.length,
          page,
          next_page: citing.data.next_page,
          query_as_run: citing.data.query_as_run,
          budget: citing.data.budget,
          cited_by_count_on_record: record.cited_by_count,
          note: "total is the number of works OpenAlex lists as citing; cited_by_count_on_record is the count stored on the paper, and the two can differ slightly",
          items: citing.data.records.map((r) => ({ title: r.title, year: r.year, doi: r.doi, arxiv_id: r.arxiv_id, openalex_id: r.openalex_id, cited_by_count: r.cited_by_count, url: r.landing_url })),
        },
      };
    };

    const crossrefBranch = async (paper: WorkRecord | null): Promise<Branch | null> => {
      if (crossref === null || !wanted.includes("crossref")) return null;
      // the DOI: the one given, or the published one of the record OpenAlex supplied
      const known = ref.kind === "doi" ? ref.doi : ([paper?.doi, ...(paper?.dois ?? [])].find((d): d is string => typeof d === "string" && d !== "" && !isArxivDoi(d)) ?? null);
      if (known === null) return { status: { source: "crossref", status: "not_covered", message: "Crossref holds DOI-registered records only; this paper has no Crossref DOI (arXiv preprints are registered with DataCite)" } };
      const work = await crossref.getWork(known, direction === "references");
      if (!work.data) return { status: work.status };
      const record = work.data.record;
      if (direction === "references") {
        const all = work.data.references;
        const slice = all.slice((page - 1) * perPage, page * perPage);
        return {
          status: work.status,
          paper: record,
          extra: {
            database: SOURCE_LABEL.crossref,
            total: all.length,
            returned: slice.length,
            page,
            next_page: page * perPage < all.length ? page + 1 : null,
            unlinked: all.filter((l) => l.doi === null).length,
            items: slice.map((l) => ({ doi: l.doi, citation: l.raw, year: l.year, matched: l.doi !== null })),
            note: "reference lines as deposited by the publisher; a line with a DOI can be resolved with resolve_public_paper",
          },
        };
      }
      return { status: { source: "crossref", status: "not_covered", message: "the public Crossref REST API does not list citing works; it gives only the count of its Cited-by service" }, paper: record, extra: { database: SOURCE_LABEL.crossref, cited_by_count_crossref: record.cited_by_count } };
    };

    // OpenAlex first: its record supplies the published DOI for the Crossref branch
    const first = await openAlexBranch();
    const second = await crossrefBranch(first?.paper ?? null);
    const statuses: SourceStatus[] = [];
    const sourceOut: Structured[] = [];
    let paper: WorkRecord | null = null;
    for (const branch of [first, second]) {
      if (branch === null) continue;
      statuses.push(branch.status);
      if (paper === null && branch.paper) paper = branch.paper;
      sourceOut.push(statusOut(branch.status, branch.extra ?? {}));
    }
    sourceOut.push(...disabled(args.sources));
    const state = overall(statuses);
    const items = sourceOut.reduce((n, s) => n + (Array.isArray(s.items) ? s.items.length : 0), 0);
    // a source that answered and found nothing says "no results"; "not covered" only when no asked
    // source can answer at all (for citing works, the public Crossref API cannot)
    const answered = statuses.some((s) => s.status === "ok");
    return {
      status: state !== "ok" ? state : items > 0 ? "ok" : answered ? "no_results" : "not_covered",
      id: idOut(ref, args.id, paper?.openalex_id ?? null),
      direction,
      paper: paper
        ? recordOut({ record: paper, sources: [paper.source], dois: paper.dois, oa_sources: paper.oa_sources, arxiv_id: paper.arxiv_id, arxiv_version: paper.arxiv_version, openalex_id: paper.openalex_id, match_basis: [], possible_same_work: [], ranks: [] }, false)
        : null,
      sources: sourceOut,
      notes: [
        "references = works this paper cites (outgoing); citing = works that cite it (incoming)",
        "reference links are matched by the source and can be incomplete: OpenAlex states that it links about 82% of printed references (documentation of November 2026); printed_reference_list shows how many lines were not linked",
        PRIVACY_NOTE,
      ],
      fetched_at: now().toISOString(),
    };
  }

  async function resolve(args: ResolveArgs): Promise<Structured> {
    const ref = parseRef(args.id ?? "");
    const title = args.title?.trim() || undefined;
    if (args.id?.trim() && ref.kind === "unknown") return invalid("id is not a DOI, an arXiv id or an OpenAlex id");
    if (ref.kind === "unknown" && !title) return invalid("give an id (DOI, arXiv id or URL, OpenAlex id) or a title");
    const got = await collect(ref, title, asked(args.sources));
    got.sourceOut.push(...disabled(args.sources));

    const wantKey = titleKey(title ?? "");
    const matches = mergeRecords(got.records)
      .map((m) => {
        const titleExact = wantKey.length > 0 && titleKey(m.record.title) === wantKey;
        const published = m.dois.filter((d) => !isArxivDoi(d));
        const versions =
          got.arxivVersions && m.arxiv_id === ref.arxiv?.id ? got.arxivVersions.map((v) => ({ ...v, url: arxivAbsUrl(m.arxiv_id ?? "", typeof v.version === "number" ? v.version : null) })) : undefined;
        return {
          // exact: the identifier names this record; title_exact: its title equals the text (no proof of identity)
          match: { basis: ref.kind === "unknown" ? "title" : ref.kind === "openalex" ? "openalex_id" : ref.kind, exact: isExact(m, ref), title_exact: titleExact || undefined },
          record: recordOut(m, false),
          identifiers: { dois: m.dois, preprint_dois: m.dois.filter(isArxivDoi), published_dois: published, arxiv_id: m.arxiv_id, arxiv_version: m.arxiv_version, openalex_id: m.openalex_id },
          published_version: published.length > 0 ? { doi: published[0]!, url: doiUrl(published[0]!) } : null,
          ...(versions ? { arxiv_versions: versions } : {}),
        };
      })
      // the record the identifier names first; among the rest, those whose title equals the text
      .sort((a, b) => Number((b.match as { exact: boolean }).exact) - Number((a.match as { exact: boolean }).exact) || Number(b.match.title_exact === true) - Number(a.match.title_exact === true));
    const state = overall(got.statuses);
    return {
      status: state === "ok" && matches.length === 0 ? "not_found" : state,
      id: idOut(ref, args.id, null),
      ...(title ? { title } : {}),
      matches,
      sources: got.sourceOut,
      notes: [
        "records from different sources were joined only when a source states the link (same DOI, same arXiv id, DOIs of one version family); a result whose title, year and first author equal another's is listed in possible_same_work and stays a separate record",
        "the arXiv versions v1…vN are one paper; arxiv_versions lists every version with its date",
        ...(ref.kind === "unknown"
          ? ["this was a title lookup: every work whose title equals the text is listed (match.basis \"title\"); an equal title alone does not prove that two records are the same paper, so check authors, year and venue before relying on one"]
          : []),
        METADATA_NOTE,
        OA_NOTE,
        PRIVACY_NOTE,
      ],
      fetched_at: now().toISOString(),
    };
  }

  /** Appends what was taken from where to the local provenance log (best effort; nothing but the cache dir). */
  async function logDownload(entry: Structured): Promise<void> {
    if (cache === null || cfg.cacheDir === null) return;
    try {
      await appendFile(join(cfg.cacheDir, "downloads.jsonl"), `${JSON.stringify(entry)}\n`, "utf8");
    } catch {
      // the log is a convenience; the tool result carries the same facts
    }
  }

  /**
   * Where the full text stands after a download call. Each step implies the one before:
   *   metadata_only → oa_url_discovered → verified_pdf → indexed.
   * `file_present_unverified`: a file of that name was already there and nothing proves what it is.
   */
  type FullTextState = "metadata_only" | "oa_url_discovered" | "file_present_unverified" | "verified_pdf" | "indexed";

  async function download(args: DownloadArgs): Promise<Structured> {
    const ref = parseRef(args.id);
    if (ref.kind === "unknown") return invalid("id must be a DOI, an arXiv id (with or without version) or an OpenAlex id");
    if (downloader === null || cfg.downloadDir === null) {
      return { status: "failed", error: "disabled", message: "downloading open-access PDFs is off (X_LIT_OA_DOWNLOAD_DIR is not set)", sources: [] };
    }
    const got = await collect(ref, undefined, asked(args.sources));
    got.sourceOut.push(...disabled(args.sources));
    const notes = [
      DOWNLOAD_NOTE,
      "license and version are what the source declares (\"unknown\" when it states none); look at the file itself before you rely on them or share it: access to a PDF is not the right to redistribute it",
      PRIVACY_NOTE,
      "full_text.state: metadata_only = no open-access copy is declared; oa_url_discovered = a copy is declared but was not downloaded; verified_pdf = saved and checked to be a complete PDF (%PDF- header, %%EOF marker, SHA-256); indexed = parsed into the local library, so the local tools can read it",
    ];
    const base: Structured = { id: idOut(ref, args.id, null), sources: got.sourceOut, notes, fetched_at: now().toISOString() };
    const merged = mergeRecords(got.records);
    if (merged.length === 0) {
      // every source that answered found nothing, or some could not be asked (their status says which)
      const someFailed = got.statuses.some((s) => FAILURES.has(s.status));
      return {
        ...base,
        status: someFailed ? "failed" : "not_found",
        paper: null,
        open_access: null,
        download: null,
        library: null,
        full_text: { state: "metadata_only", reason: someFailed ? "no source could answer; see sources[].status" : "no enabled source knows this identifier" },
      };
    }
    const best = merged.find((m) => isExact(m, ref)) ?? merged[0]!;
    const copies = best.oa_sources;
    const openAccess: Structured = {
      declared: copies.length > 0,
      oa_status: best.record.oa.status,
      copies: copies.map(copyOut),
    };
    const paper: Structured = { title: best.record.title, year: best.record.year, doi: best.record.doi, arxiv_id: best.arxiv_id, authors: best.record.authors.slice(0, 10).map((a) => a.name), venue: best.record.venue };
    if (copies.length === 0) {
      return {
        ...base,
        status: "no_open_access",
        paper,
        open_access: openAccess,
        download: null,
        library: null,
        full_text: { state: "metadata_only", reason: "no enabled source declares an open-access copy" },
        more: "no enabled source declares an open-access copy, so nothing was downloaded; the paper is not fetched from anywhere else. Get it through your library's subscription and put the PDF into X_LIT_PDF_ROOT",
      };
    }
    const direct = copies.filter((copy) => directUrlOf(copy) !== null);
    if (direct.length === 0) {
      return {
        ...base,
        status: "no_direct_pdf",
        paper,
        open_access: openAccess,
        download: null,
        library: null,
        full_text: { state: "oa_url_discovered", reason: "the declared copies have no direct PDF address" },
        more: "the sources declare open-access copies but give no direct PDF address: open one of the copies in a browser, save the PDF into X_LIT_PDF_ROOT and call refresh_index",
      };
    }
    const prefer = args.preferHost?.trim().toLowerCase() || undefined;
    const ordered = [...direct].sort((a, b) => compareRanks(copyRank(a, prefer), copyRank(b, prefer)));
    const fileName = paperFileName(best.record, { dois: best.dois, arxiv_id: best.arxiv_id, openalex_id: best.openalex_id });
    const outcome = await downloader.save(ordered, cfg.downloadDir, fileName, { title: best.record.title, year: best.record.year, dois: best.dois, arxiv_id: best.arxiv_id, openalex_id: best.openalex_id });
    const saved: Structured | null =
      outcome.saved === null
        ? null
        : {
            path: outcome.saved.file,
            name: outcome.saved.name,
            bytes: outcome.saved.bytes,
            sha256: outcome.saved.sha256,
            url: outcome.saved.url,
            final_url: outcome.saved.final_url,
            redirects: outcome.saved.redirects,
            host: outcome.saved.host,
            retrieved_at: outcome.saved.retrieved_at,
            seconds: outcome.saved.seconds,
            content_type: outcome.saved.content_type,
            license: outcome.saved.copy.license ?? "unknown",
            version: outcome.saved.copy.version ?? "unknown",
            declared_by: outcome.saved.copy.source,
            verification: outcome.saved.verification,
            provenance_file: provenancePath(outcome.saved.file),
          };
    if (outcome.saved !== null) {
      const s = outcome.saved;
      await logDownload({ at: s.retrieved_at, title: best.record.title, year: best.record.year, dois: best.dois, arxiv_id: best.arxiv_id, url: s.url, final_url: s.final_url, host: s.host, license: s.copy.license, version: s.copy.version, declared_by: s.copy.source, file: s.file, sha256: s.sha256, bytes: s.bytes });
    }
    const alreadyPresent: Structured | null =
      outcome.existing === null
        ? null
        : { path: outcome.existing.file, name: outcome.existing.name, bytes: outcome.existing.bytes, verified: outcome.existing.verified, ...(outcome.existing.provenance ? { provenance: outcome.existing.provenance } : {}) };
    const file = outcome.saved?.file ?? outcome.existing?.file ?? null;
    let library: IngestReport | null = null;
    if (file !== null) {
      if (deps.ingest) {
        try {
          library = await deps.ingest(file);
        } catch (error) {
          library = { indexed: false, paper_id: null, message: `the library could not add the file: ${error instanceof Error ? error.message : String(error)}` };
        }
      } else {
        library = { indexed: false, paper_id: null, message: "the download folder is not inside X_LIT_PDF_ROOT, so the file is not part of the local library: move it into the PDF folder yourself and call refresh_index to read it" };
      }
    }
    let state: FullTextState;
    if (outcome.state === "failed") state = "oa_url_discovered";
    else if (outcome.state === "already_saved" && outcome.existing?.verified !== true) state = "file_present_unverified";
    else state = library?.indexed === true ? "indexed" : "verified_pdf";
    const fileOnDisk = state === "verified_pdf" || state === "indexed";
    const readNext =
      state === "indexed"
        ? `read it with get_paper_structure, read_paper_pages and render_paper_page (paper_id ${library?.paper_id}); search_papers and list_papers find it from now on`
        : fileOnDisk
          ? "the file is not in the local library (the download folder is outside X_LIT_PDF_ROOT or it could not be parsed): move it into the PDF folder and call refresh_index to read it"
          : undefined;
    return {
      ...base,
      status: outcome.state,
      paper,
      open_access: { ...openAccess, tried: ordered.filter((copy) => directUrlOf(copy) !== null).map((copy) => copy.host) },
      download: { directory: cfg.downloadDir, file_name: fileName, state: outcome.state, attempts: outcome.attempts.map(attemptOut), saved, already_present: alreadyPresent, stop_reason: outcome.stop_reason },
      full_text: { state, ...(state === "oa_url_discovered" && outcome.state === "failed" ? { reason: "no declared copy could be downloaded; see download.attempts" } : {}) },
      library,
      more:
        outcome.state === "failed"
          ? "no copy could be downloaded automatically; open_access.copies lists the pages where the paper is declared open, to fetch it in a browser (nothing is taken from a site that refuses)"
          : readNext,
    };
  }

  return { discover, count, trace, resolve, download, sources };
}

/** the part of a provider's list result that discover needs */
interface ProviderList {
  status: SourceStatus;
  data: { records: WorkRecord[]; next_page: number | null; total: number | null; query_as_run: string | null; notes: string[] } | null;
}
