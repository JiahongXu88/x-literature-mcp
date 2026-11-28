/**
 * OpenAlex (https://api.openalex.org): primary source for discovery, per-year counts and
 * bidirectional citation tracking. Facts used here were verified against the official docs
 * on 2026-11-27 (help.openalex.org): works are CC0; without a key the daily budget is
 * $0.10 per IP address (a search costs $0.001, a list $0.0001, single records are free);
 * basic paging reaches the first 10,000 results; `group_by=publication_year` counts in one
 * request; `referenced_works` + `filter=cites:` are the two citation directions.
 * Checked against the live API on 2026-11-28: a work answers only the fields named in `select`
 * (`referenced_works` has to be asked for), and the sort order is the parameter `sort=…`.
 */

import { doiUrl, hostOf, normalizeDoi, normalizeIssn, parseArxivRef, yearOf } from "../ids.js";
import type { HttpResult } from "../http.js";
import { fromHttp, ok, state, statusFromFailure, type PageSpec, type ProviderContext, type ProviderResult, type QuerySpec } from "../provider.js";
import { extractResources } from "../resources.js";
import type { OaSource, SourceStatus, WorkRecord } from "../types.js";

const LIST_SELECT =
  "id,doi,title,publication_year,publication_date,type,authorships,primary_location,best_oa_location,open_access,locations,abstract_inverted_index,keywords,cited_by_count,referenced_works_count,is_retracted,language,ids,biblio";
const CITE_SELECT =
  "id,doi,title,publication_year,publication_date,type,authorships,primary_location,best_oa_location,open_access,cited_by_count,language,ids,is_retracted";
/** The works a paper cites. The single-work route answers only the fields `select` names, so this has to be asked for by name. */
const REFERENCED_WORKS = ",referenced_works";
export const MAX_IDS_PER_REQUEST = 50;

export const OPENALEX_COVERAGE =
  "OpenAlex, default (core) corpus of roughly 300 million works built from Crossref, PubMed, DataCite, repositories and more; the opt-in expansion corpus (repository records and datasets), retracted or withdrawn works and pieces of other works are not counted; Chinese-language journals indexed only by CNKI are largely absent";

type Json = Record<string, unknown>;

interface ApiEnvelope {
  meta?: Json;
  results?: Json[];
  group_by?: Array<{ key: string; key_display_name?: string; count: number }>;
}

function parseJson(result: HttpResult): { json: unknown } | { bad: true } {
  if (!result.ok || result.status !== 200) return { bad: true };
  try {
    return { json: JSON.parse(result.body) as unknown };
  } catch {
    return { bad: true };
  }
}

function failureOrInvalid(source: "openalex", result: HttpResult, what: string): SourceStatus {
  if (!result.ok) return statusFromFailure(source, result);
  return state(source, "invalid_response", `OpenAlex returned an answer that is not JSON (${what})`);
}

export interface OpenAlexBudget {
  cost_usd: number | null;
  remaining_usd: number | null;
  limit_usd: number | null;
  /** seconds until the daily budget resets (midnight UTC) */
  resets_in_s: number | null;
  /** false when no key was sent (the budget is then shared by everyone on the same IP address) */
  key: boolean;
}

function budgetOf(result: HttpResult, meta: Json | undefined, key: boolean): OpenAlexBudget {
  const h = result.ok ? result.headers : {};
  const num = (value: string | undefined) => (value !== undefined && value !== "" && Number.isFinite(Number(value)) ? Number(value) : null);
  return {
    cost_usd: typeof meta?.cost_usd === "number" ? meta.cost_usd : num(h["x-ratelimit-cost-usd"]),
    remaining_usd: num(h["x-ratelimit-remaining-usd"]),
    limit_usd: num(h["x-ratelimit-limit-usd"]),
    resets_in_s: num(h["x-ratelimit-reset"]),
    key,
  };
}

/** Rebuilds the abstract from OpenAlex's inverted index (words mapped to positions). */
export function abstractFromInverted(index: unknown): string | null {
  if (index === null || index === undefined || typeof index !== "object") return null;
  const slots: string[] = [];
  for (const [word, positions] of Object.entries(index as Record<string, unknown>)) {
    if (!Array.isArray(positions)) continue;
    for (const position of positions) {
      if (typeof position === "number" && position >= 0 && position < 200_000) slots[position] = word;
    }
  }
  if (slots.length === 0) return null;
  // an address is stored word by word ("https://" "github." "com/" …): glue such pieces together again
  const out: string[] = [];
  const urlSafe = /^[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+$/u;
  for (let i = 0; i < slots.length; i += 1) {
    const token = slots[i] ?? "";
    if (!/^https?:\/\//iu.test(token) || !urlSafe.test(token)) {
      out.push(token);
      continue;
    }
    let url = token;
    let j = i + 1;
    for (; j < slots.length; j += 1) {
      const next = slots[j] ?? "";
      if (!urlSafe.test(next) || /^https?:\/\//iu.test(next)) break;
      const hasPath = /https?:\/\/[^/]+\/[^/]*\S/u.test(url) && !/\/$/u.test(url);
      if (hasPath && !/^[/.?#=]/u.test(next)) break;
      url += next;
    }
    i = j - 1;
    out.push(url.replace(/[.,;:!?]+$/u, ""));
  }
  return out.join(" ");
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function toRecord(w: Json, rank: number | null, withAbstract: boolean): WorkRecord {
  const id = text(w.id)?.split("/").pop() ?? null;
  const doi = normalizeDoi(text(w.doi) ?? "");
  const dois = new Set<string>();
  if (doi) dois.add(doi);
  const oaSources: OaSource[] = [];
  const licenses: string[] = [];
  const seenOa = new Set<string>();
  const addOa = (location: unknown): void => {
    if (location === null || location === undefined || typeof location !== "object") return;
    const l = location as Json;
    const locationDoi = normalizeDoi(text(l.doi) ?? "");
    if (locationDoi) dois.add(locationDoi);
    if (l.is_oa !== true) return;
    const url = text(l.landing_page_url) ?? text(l.pdf_url);
    if (url === null || seenOa.has(url)) return;
    seenOa.add(url);
    oaSources.push({
      url: text(l.landing_page_url),
      pdf_url: text(l.pdf_url),
      license: text(l.license),
      version: text(l.version),
      // the host of the address a reader would fetch: the PDF's when the source gives one
      host: hostOf(text(l.pdf_url) ?? text(l.landing_page_url) ?? ""),
      source: "openalex",
    });
  };
  addOa(w.best_oa_location);
  if (Array.isArray(w.locations)) {
    for (const l of w.locations) {
      addOa(l);
      const license = text((l as Json | null)?.license);
      if (license && !licenses.includes(license)) licenses.push(license);
    }
  }
  const ids = (w.ids ?? {}) as Json;
  const arxiv = parseArxivRef(text(ids.arxiv) ?? "") ?? [...dois].map((d) => parseArxivRef(d)).find((a) => a !== null) ?? null;
  if (arxiv) dois.add(`10.48550/arxiv.${arxiv.id}`);
  const primary = (w.primary_location ?? {}) as Json;
  const source = (primary.source ?? {}) as Json;
  const biblio = (w.biblio ?? {}) as Json;
  const authors = Array.isArray(w.authorships)
    ? w.authorships.slice(0, 50).map((a) => {
        const item = a as Json;
        const author = (item.author ?? {}) as Json;
        return { name: text(item.raw_author_name) ?? text(author.display_name) ?? "", given: text(author.given) ?? undefined, family: text(author.family) ?? undefined };
      })
    : [];
  const abstract = withAbstract ? abstractFromInverted(w.abstract_inverted_index) : null;
  const oa = (w.open_access ?? {}) as Json;
  const type = text(w.type);
  return {
    key: doi ? `doi:${doi}` : arxiv ? `arxiv:${arxiv.id}` : `openalex:${id ?? ""}`,
    title: text(w.title) ?? text(w.display_name) ?? "",
    year: yearOf(w.publication_year),
    date: text(w.publication_date),
    type,
    authors,
    venue: text(source.display_name),
    volume: text(biblio.volume),
    issue: text(biblio.issue),
    pages: text(biblio.first_page) ? `${text(biblio.first_page)}${text(biblio.last_page) ? `-${text(biblio.last_page)}` : ""}` : null,
    publisher: text(source.host_organization_name ?? (source.host_organization as Json | undefined)?.display_name ?? ""),
    doi,
    dois: [...dois],
    arxiv_id: arxiv?.id ?? null,
    arxiv_version: arxiv?.version ?? null,
    openalex_id: id,
    abstract,
    keywords: Array.isArray(w.keywords)
      ? w.keywords.map((k) => text((k as Json).display_name) ?? text((k as Json).keyword) ?? "").filter((k) => k !== "")
      : [],
    language: text(w.language),
    cited_by_count: typeof w.cited_by_count === "number" ? w.cited_by_count : null,
    reference_count: typeof w.referenced_works_count === "number" ? w.referenced_works_count : null,
    is_retracted: w.is_retracted === true ? true : null,
    oa: { is_oa: typeof oa.is_oa === "boolean" ? oa.is_oa : null, status: text(oa.oa_status) },
    oa_sources: oaSources,
    declared_licenses: licenses,
    resources: abstract ? extractResources([{ text: abstract, declared_in: "abstract" }]) : [],
    landing_url: text(primary.landing_page_url) ?? (doi ? doiUrl(doi) : null),
    rank,
    score: typeof w.relevance_score === "number" ? w.relevance_score : null,
    source: { source: "openalex", id: id ?? doi ?? "", url: id ? `https://openalex.org/${id}` : doi ? doiUrl(doi) : null, raw_type: type },
  };
}

function searchParam(spec: QuerySpec): string | null {
  const raw = spec.text?.trim();
  if (!raw) return null;
  const q = spec.match === "phrase" ? `"${raw.replace(/"/gu, "").trim()}"` : raw;
  const field = spec.searchIn === "title" ? "search.title" : spec.searchIn === "fulltext" ? "search" : "search.title_abstract_keywords";
  return `${field}=${encodeURIComponent(q).replace(/%20/gu, "+")}`;
}

function venueKind(venue: string | undefined): { kind: "issn"; value: string } | { kind: "id"; value: string } | { kind: "name"; value: string } | null {
  if (!venue) return null;
  const v = venue.trim();
  const issn = normalizeIssn(v);
  if (issn && /\d{4}-\d{3}[\dX]/iu.test(v)) return { kind: "issn", value: `${issn.slice(0, 4)}-${issn.slice(4)}` };
  if (/^S\d+$/u.test(v)) return { kind: "id", value: v };
  return v.length >= 2 ? { kind: "name", value: v } : null;
}

async function resolveVenue(ctx: ProviderContext, spec: QuerySpec): Promise<{ filter: string | null; info: Record<string, unknown> | null; status: SourceStatus | null }> {
  const venue = venueKind(spec.venue);
  if (venue === null) return { filter: null, info: null, status: null };
  if (venue.kind === "issn") return { filter: `primary_location.source.issn:${venue.value}`, info: { issn: venue.value }, status: null };
  if (venue.kind === "id") return { filter: `primary_location.source.id:${venue.value}`, info: { openalex_source_id: venue.value }, status: null };
  const url = `${ctx.cfg.baseUrls.openalex}/sources?search=${encodeURIComponent(venue.value).replace(/%20/gu, "+")}&per_page=5&select=id,display_name,issn_l,type,works_count`;
  const result = await ctx.http.get("openalex", url, { ttlS: 7 * 24 * 3600, accept: "application/json", auth: "openalex" });
  const parsed = parseJson(result);
  if ("bad" in parsed) return { filter: null, info: null, status: failureOrInvalid("openalex", result, "venue lookup") };
  const results = ((parsed.json as ApiEnvelope).results ?? []).map((r) => ({
    id: text(r.id)?.split("/").pop() ?? null,
    name: text(r.display_name),
    issn: text(r.issn_l),
    type: text(r.type),
    works_count: typeof r.works_count === "number" ? r.works_count : null,
  }));
  const first = results[0];
  if (!first?.id) return { filter: null, info: null, status: state("openalex", "no_results", `OpenAlex knows no source named "${venue.value}"`) };
  return {
    filter: `primary_location.source.id:${first.id}`,
    info: {
      openalex_source_id: first.id,
      name: first.name,
      issn: first.issn,
      type: first.type,
      works_count: first.works_count,
      note: results.length > 1 ? `first of ${results.length} sources with a similar name; pass an ISSN or the S-id to be exact` : "matched by name; pass an ISSN or the S-id to be exact",
      candidates: results.slice(0, 5),
    },
    status: null,
  };
}

function filtersOf(spec: QuerySpec, venueFilter: string | null): string[] {
  const filters: string[] = [];
  if (spec.yearFrom !== undefined) filters.push(`from_publication_date:${spec.yearFrom}-01-01`);
  if (spec.yearTo !== undefined) filters.push(`to_publication_date:${spec.yearTo}-12-31`);
  const types = (spec.types ?? []).filter((t) => /^[a-z0-9-]+$/u.test(t));
  if (types.length > 0) filters.push(`type:${types.join("|")}`);
  if (venueFilter) filters.push(venueFilter);
  if (spec.oaOnly) filters.push("is_oa:true");
  return filters;
}

const SORT_PARAM: Record<PageSpec["sort"], string | null> = { relevance: null, cited: "cited_by_count:desc", newest: "publication_date:desc" };

/** what a query could not do on OpenAlex, so the caller is told instead of left guessing */
function unapplied(spec: QuerySpec, venueInfo: Record<string, unknown> | null): string[] {
  const notes: string[] = [];
  if (spec.searchIn === "fulltext") notes.push("full-text search covers only works whose full text OpenAlex holds (about 60 million); every other work matches on title, abstract and keywords");
  if (spec.match === "words") notes.push("words mode is one OpenAlex search: stemmed, stop words removed, every word must occur");
  if (spec.match === "boolean") notes.push("boolean mode: the query was sent as written (use uppercase AND / OR / NOT and quoted phrases)");
  if (venueInfo?.note) notes.push(String(venueInfo.note));
  if (spec.yearFrom !== undefined || spec.yearTo !== undefined) notes.push("years are applied to the publication date OpenAlex records for the work");
  return notes;
}

export interface OpenAlexList {
  total: number | null;
  records: WorkRecord[];
  page: number;
  next_page: number | null;
  query_as_run: string | null;
  budget: OpenAlexBudget;
  venue: Record<string, unknown> | null;
  notes: string[];
}

export class OpenAlexProvider {
  constructor(private readonly ctx: ProviderContext) {}

  async search(spec: QuerySpec, page: PageSpec): Promise<ProviderResult<OpenAlexList>> {
    const search = searchParam(spec);
    if (!search && !spec.venue) return { status: state("openalex", "not_covered", "give a query or a venue"), data: null };
    const venue = await resolveVenue(this.ctx, spec);
    if (venue.status) return { status: venue.status, data: null };
    const params = [
      search,
      filtersOf(spec, venue.filter).length > 0 ? `filter=${filtersOf(spec, venue.filter).join(",")}` : null,
      // the sort order is a parameter of its own ("sort=cited_by_count:desc"), not a bare value
      SORT_PARAM[page.sort] !== null ? `sort=${SORT_PARAM[page.sort]}` : null,
      `page=${page.page}`,
      `per_page=${page.perPage}`,
      `select=${LIST_SELECT}`,
    ].filter((x): x is string => x !== null);
    const url = `${this.ctx.cfg.baseUrls.openalex}/works?${params.join("&")}`;
    const result = await this.ctx.http.get("openalex", url, { ttlS: 6 * 3600, accept: "application/json", auth: "openalex" });
    const parsed = parseJson(result);
    if ("bad" in parsed) return { status: failureOrInvalid("openalex", result, "works list"), data: null };
    const body = parsed.json as ApiEnvelope;
    const meta = body.meta ?? {};
    const results = body.results ?? [];
    const total = typeof meta.count === "number" ? meta.count : null;
    const next = total !== null && page.page * page.perPage < total && page.page * page.perPage < 10_000 ? page.page + 1 : null;
    return {
      status: fromHttp(ok("openalex", results.length === 0 ? { status: "no_results" } : {}), result),
      data: {
        total,
        records: results.map((w, i) => toRecord(w, (page.page - 1) * page.perPage + i + 1, true)),
        page: page.page,
        next_page: next,
        query_as_run: text((meta.x_query as Json | undefined)?.oql) ?? text((meta.x_query as Json | undefined)?.url) ?? null,
        budget: budgetOf(result, meta, this.ctx.cfg.openalexKey !== null),
        venue: venue.info,
        notes: unapplied(spec, venue.info),
      },
    };
  }

  /** Counts one work once (preprint and published article are one work when the metadata links them). */
  async countByYear(spec: QuerySpec): Promise<ProviderResult<{ total: number; by_year: Map<number, number>; query_as_run: string | null; budget: OpenAlexBudget; venue: Record<string, unknown> | null }>> {
    const search = searchParam(spec);
    if (!search && !spec.venue) return { status: state("openalex", "not_covered", "give a query or a venue"), data: null };
    const venue = await resolveVenue(this.ctx, spec);
    if (venue.status) return { status: venue.status, data: null };
    const filters = filtersOf(spec, venue.filter);
    const params = [search, filters.length > 0 ? `filter=${filters.join(",")}` : null, "group_by=publication_year", "per_page=200"].filter((x): x is string => x !== null);
    const url = `${this.ctx.cfg.baseUrls.openalex}/works?${params.join("&")}`;
    const result = await this.ctx.http.get("openalex", url, { ttlS: 6 * 3600, accept: "application/json", auth: "openalex" });
    const parsed = parseJson(result);
    if ("bad" in parsed) return { status: failureOrInvalid("openalex", result, "year counts"), data: null };
    const body = parsed.json as ApiEnvelope;
    const meta = body.meta ?? {};
    const byYear = new Map<number, number>();
    for (const group of body.group_by ?? []) {
      const year = /^\d{4}$/u.test(group.key) ? Number(group.key) : null;
      if (year !== null) byYear.set(year, (byYear.get(year) ?? 0) + group.count);
    }
    return {
      status: fromHttp(ok("openalex"), result),
      data: {
        total: typeof meta.count === "number" ? meta.count : 0,
        by_year: byYear,
        query_as_run: text((meta.x_query as Json | undefined)?.oql) ?? null,
        budget: budgetOf(result, meta, this.ctx.cfg.openalexKey !== null),
        venue: venue.info,
      },
    };
  }

  /** One work by DOI, OpenAlex id or (through its DataCite DOI) arXiv id; 404 is a clean `not_found`. With `withReferences`, the works it cites are asked for too. */
  async getWork(ref: { doi?: string | null; openalex?: string | null; arxiv?: string | null }, withReferences = false): Promise<ProviderResult<{ record: WorkRecord; raw: Json }>> {
    const path = ref.openalex ? ref.openalex : `doi:${ref.doi ?? (ref.arxiv ? `10.48550/arxiv.${ref.arxiv}` : "")}`;
    if (path === "doi:") return { status: state("openalex", "invalid_query", "no usable identifier"), data: null };
    const select = withReferences ? `${LIST_SELECT}${REFERENCED_WORKS}` : LIST_SELECT;
    const url = `${this.ctx.cfg.baseUrls.openalex}/works/${encodeURIComponent(path)}?select=${select}`;
    const result = await this.ctx.http.get("openalex", url, { ttlS: 24 * 3600, accept: "application/json", auth: "openalex" });
    const parsed = parseJson(result);
    if ("bad" in parsed) return { status: failureOrInvalid("openalex", result, "work"), data: null };
    const w = parsed.json as Json;
    return { status: fromHttp(ok("openalex"), result), data: { record: toRecord(w, null, true), raw: w } };
  }

  /** Up to 50 works by OpenAlex id in one request; the caller gets them back in the order it asked for. */
  async listByIds(ids: string[]): Promise<ProviderResult<WorkRecord[]>> {
    if (ids.length === 0) return { status: ok("openalex"), data: [] };
    if (ids.length > MAX_IDS_PER_REQUEST) return { status: state("openalex", "invalid_query", `at most ${MAX_IDS_PER_REQUEST} ids per request`), data: null };
    const url = `${this.ctx.cfg.baseUrls.openalex}/works?filter=openalex:${ids.join("|")}&per_page=${ids.length}&select=${CITE_SELECT}`;
    const result = await this.ctx.http.get("openalex", url, { ttlS: 6 * 3600, accept: "application/json", auth: "openalex" });
    const parsed = parseJson(result);
    if ("bad" in parsed) return { status: failureOrInvalid("openalex", result, "works by id"), data: null };
    const body = parsed.json as ApiEnvelope;
    const byId = new Map<string, WorkRecord>();
    for (const w of body.results ?? []) {
      const record = toRecord(w, null, false);
      if (record.openalex_id) byId.set(record.openalex_id, record);
    }
    const ordered = ids.map((id) => byId.get(id.toUpperCase())).filter((r): r is WorkRecord => r !== undefined);
    const missing = ids.length - ordered.length;
    return { status: fromHttp(ok("openalex", missing > 0 ? { message: `${missing} of ${ids.length} works are no longer listed (merged or removed) and were skipped` } : {}), result), data: ordered };
  }

  async citing(openalexId: string, page: PageSpec): Promise<ProviderResult<OpenAlexList>> {
    const sort = page.sort === "relevance" ? "cited_by_count:desc" : SORT_PARAM[page.sort];
    const params = [`filter=cites:${openalexId}`, `sort=${sort}`, `page=${page.page}`, `per_page=${page.perPage}`, `select=${CITE_SELECT}`];
    const url = `${this.ctx.cfg.baseUrls.openalex}/works?${params.join("&")}`;
    const result = await this.ctx.http.get("openalex", url, { ttlS: 6 * 3600, accept: "application/json", auth: "openalex" });
    const parsed = parseJson(result);
    if ("bad" in parsed) return { status: failureOrInvalid("openalex", result, "citing works"), data: null };
    const body = parsed.json as ApiEnvelope;
    const meta = body.meta ?? {};
    const results = body.results ?? [];
    const total = typeof meta.count === "number" ? meta.count : null;
    const next = total !== null && page.page * page.perPage < total && page.page * page.perPage < 10_000 ? page.page + 1 : null;
    return {
      status: fromHttp(ok("openalex", results.length === 0 ? { status: "no_results" } : {}), result),
      data: {
        total,
        records: results.map((w, i) => toRecord(w, (page.page - 1) * page.perPage + i + 1, false)),
        page: page.page,
        next_page: next,
        query_as_run: text((meta.x_query as Json | undefined)?.oql) ?? null,
        budget: budgetOf(result, meta, this.ctx.cfg.openalexKey !== null),
        venue: null,
        notes: [],
      },
    };
  }

  /** The printed reference list: every line, matched to a work or not. Free of charge. */
  async referenceList(openalexId: string): Promise<ProviderResult<{ lines: number; matched: number; unmatched: string[] }>> {
    const url = `${this.ctx.cfg.baseUrls.openalex}/works/${openalexId}/references`;
    const result = await this.ctx.http.get("openalex", url, { ttlS: 24 * 3600, accept: "application/json", auth: "openalex" });
    const parsed = parseJson(result);
    if ("bad" in parsed) return { status: failureOrInvalid("openalex", result, "reference list"), data: null };
    const references = ((parsed.json as { references?: Json[] }).references ?? []) as Json[];
    const unmatched = references.filter((r) => typeof r.work_id !== "string").map((r) => text(r.raw_reference_string) ?? text(r.raw_doi) ?? "(no text)");
    return { status: fromHttp(ok("openalex"), result), data: { lines: references.length, matched: references.length - unmatched.length, unmatched } };
  }
}
