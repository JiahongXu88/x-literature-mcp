/**
 * Crossref (https://api.crossref.org): supplementary source. It is authoritative for DOI metadata
 * (publisher-deposited records, deposited reference lists with DOIs, licences, citation counts of
 * its Cited-by service) and exact for journal-scoped counts. Its text search is a fuzzy relevance
 * query whose totals are NOT topic counts, so they are always reported as approximate.
 * Facts verified against api.crossref.org (Swagger 4.11.3) and crossref.org documentation on 2026-11-27,
 * and against the live API on 2026-11-28 (what each route accepts in `select`, the shape of a 404).
 */

import { doiUrl, hostOf, normalizeDoi, normalizeIssn, yearOf } from "../ids.js";
import type { HttpResult } from "../http.js";
import { fromHttp, ok, state, statusFromFailure, type PageSpec, type ProviderContext, type ProviderResult, type QuerySpec } from "../provider.js";
import { extractResources, isOpenLicense, stripMarkup } from "../resources.js";
import type { OaSource, SourceStatus, WorkRecord } from "../types.js";

/**
 * Fields asked of the LIST route (/works). The route validates `select` against what it offers and
 * answers HTTP 400 for any other name: "reference-count" is not among them (checked against the live
 * API on 2026-11-28; the list it printed is in tests/discovery.test.ts). The single-work route takes
 * no `select` at all and returns the whole record.
 */
const LIST_SELECT = "DOI,title,subtitle,author,issued,published,type,container-title,is-referenced-by-count,URL,license,link,abstract,ISSN,volume,issue,page,publisher";
/** per-year requests are exact; longer ranges fall back to one approximate facet request */
const MAX_YEAR_REQUESTS = 12;

export const CROSSREF_COVERAGE =
  "Crossref: records that publishers and other DOI registrants deposited (journal articles, proceedings, books, preprints, datasets); reference lists and citation counts exist only where the depositor provided them; citation counts come from Crossref Cited-by and are lower than total citations";

const TYPE_MAP: Record<string, string> = {
  article: "journal-article",
  "conference-paper": "proceedings-article",
  preprint: "posted-content",
  review: "journal-article",
  letter: "journal-article",
  editorial: "journal-article",
  "book": "book",
  "book-chapter": "book-chapter",
  monograph: "monograph",
  report: "report",
  dissertation: "dissertation",
  dataset: "dataset",
  standard: "standard",
  "posted-content": "posted-content",
  "journal-article": "journal-article",
  "proceedings-article": "proceedings-article",
};
const VERSION_NAME: Record<string, string> = { vor: "publishedVersion", am: "acceptedVersion", tdm: "acceptedVersion", "unspecified": "unspecified" };
/** registration agencies as the agency endpoint names them */
const AGENCY_NAME: Record<string, string> = { datacite: "DataCite", medra: "mEDRA" };

type Json = Record<string, unknown>;

function parseJson(result: HttpResult): { json: unknown } | { bad: true } {
  if (!result.ok || result.status !== 200) return { bad: true };
  try {
    return { json: JSON.parse(result.body) as unknown };
  } catch {
    return { bad: true };
  }
}

function failureOrInvalid(result: HttpResult, what: string): SourceStatus {
  if (!result.ok) return statusFromFailure("crossref", result);
  return state("crossref", "invalid_response", `Crossref returned an answer that is not JSON (${what})`);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function datePartsOf(item: Json): number[] | null {
  for (const key of ["issued", "published", "published-print", "published-online", "created"]) {
    const parts = (item[key] as Json | undefined)?.["date-parts"];
    if (Array.isArray(parts) && Array.isArray(parts[0]) && parts[0].length > 0) return parts[0].filter((n) => typeof n === "number") as number[];
  }
  return null;
}

function toRecord(item: Json, rank: number | null): WorkRecord {
  const title = text((item.title as string[] | undefined)?.[0]);
  const subtitle = text((item.subtitle as string[] | undefined)?.[0]);
  const doi = normalizeDoi(text(item.DOI) ?? "");
  const parts = datePartsOf(item);
  const date = parts && parts.length > 0 ? parts.map((n, i) => (i === 0 ? String(n) : String(n).padStart(2, "0"))).join("-") : null;
  const authors = (Array.isArray(item.author) ? item.author : []).slice(0, 50).map((a) => {
    const given = text((a as Json).given) ?? undefined;
    const family = text((a as Json).family) ?? undefined;
    return { name: text((a as Json).name) ?? [given, family].filter(Boolean).join(" "), given, family };
  });
  const licenses = (Array.isArray(item.license) ? item.license : []).map((l) => text((l as Json).URL)).filter((v): v is string => v !== null);
  const openLicenses = licenses.filter(isOpenLicense);
  const primaryUrl = text(((item.resource as Json | undefined)?.primary as Json | undefined)?.URL);
  const pdfLink = (Array.isArray(item.link) ? item.link : [])
    .map((l) => l as Json)
    .find((l) => /pdf/iu.test(text(l["content-type"]) ?? "") && text(l.URL) !== null && text(l["intended-application"]) !== "similarity-checking");
  const oaSources: OaSource[] =
    openLicenses.length > 0 && (primaryUrl !== null || pdfLink !== undefined)
      ? [
          {
            url: primaryUrl,
            pdf_url: pdfLink ? text(pdfLink.URL) : null,
            license: openLicenses[0] ?? null,
            version: pdfLink ? (VERSION_NAME[text(pdfLink["content-version"]) ?? ""] ?? text(pdfLink["content-version"])) : null,
            // the host of the address a reader would fetch: the PDF's when the record gives one
            host: hostOf((pdfLink ? text(pdfLink.URL) : null) ?? primaryUrl ?? ""),
            source: "crossref",
          },
        ]
      : [];
  const abstract = stripMarkup(text(item.abstract));
  const type = text(item.type);
  return {
    key: doi ? `doi:${doi}` : `crossref:${text(item.DOI) ?? rank ?? ""}`,
    title: title ? `${title}${subtitle ? `: ${subtitle}` : ""}` : "",
    year: parts && parts.length > 0 ? parts[0]! : null,
    date,
    type,
    authors,
    venue: text((item["container-title"] as string[] | undefined)?.[0]),
    volume: text(item.volume),
    issue: text(item.issue),
    pages: text(item.page),
    publisher: text(item.publisher),
    doi,
    dois: doi ? [doi] : [],
    arxiv_id: null,
    arxiv_version: null,
    openalex_id: null,
    abstract,
    keywords: [],
    language: text((item.language as string | undefined) ?? ""),
    cited_by_count: typeof item["is-referenced-by-count"] === "number" ? item["is-referenced-by-count"] : null,
    // printed as "reference-count" on a work; the full record also carries a "references-count" field
    reference_count: typeof item["reference-count"] === "number" ? item["reference-count"] : typeof item["references-count"] === "number" ? item["references-count"] : null,
    is_retracted: null,
    oa: { is_oa: openLicenses.length > 0 ? true : null, status: openLicenses.length > 0 ? "open_license_declared" : null },
    oa_sources: oaSources,
    declared_licenses: [...new Set(licenses)],
    resources: abstract ? extractResources([{ text: abstract, declared_in: "abstract" }]) : [],
    landing_url: text(item.URL) ?? (doi ? doiUrl(doi) : null),
    rank,
    score: typeof item.score === "number" ? item.score : null,
    source: { source: "crossref", id: text(item.DOI) ?? "", url: doi ? doiUrl(doi) : null, raw_type: type },
  };
}

export interface ReferenceLine {
  doi: string | null;
  /** the reference as printed or as deposited */
  raw: string;
  year: number | null;
  key: string | null;
}

export function referenceLines(item: Json): ReferenceLine[] {
  return (Array.isArray(item.reference) ? item.reference : []).map((r) => {
    const line = r as Json;
    const raw =
      text(line.unstructured) ??
      [text(line.author), text(line.year), text(line["article-title"]), text(line["journal-title"]), line.volume ? `vol. ${String(line.volume)}` : null, line["first-page"] ? `p. ${String(line["first-page"])}` : null]
        .filter(Boolean)
        .join(" ");
    const doi = normalizeDoi(text(line.DOI) ?? "");
    // a line the publisher deposited with a DOI and no text says so (seen live: IEEE deposits DOIs only)
    const printed = raw !== null && raw !== "" ? raw : doi ? "(deposited with a DOI only; no text)" : "";
    return { doi, raw: printed, year: yearOf(line.year), key: text(line.key) };
  });
}

function mailto(ctx: ProviderContext): string {
  return ctx.cfg.mailto ? `&mailto=${encodeURIComponent(ctx.cfg.mailto)}` : "";
}

/** Crossref has no phrase or boolean search: the words go in as they are (the title field, or every bibliographic field). */
function searchParam(spec: QuerySpec): string | null {
  const raw = spec.text?.trim();
  if (!raw) return null;
  const words = encodeURIComponent(raw.replace(/"/gu, "").trim());
  return spec.searchIn === "title" ? `query.title=${words}` : `query.bibliographic=${words}`;
}

function filtersOf(spec: QuerySpec): string[] {
  const filters: string[] = [];
  if (spec.yearFrom !== undefined) filters.push(`from-pub-date:${spec.yearFrom}-01-01`);
  if (spec.yearTo !== undefined) filters.push(`until-pub-date:${spec.yearTo}-12-31`);
  const types = spec.types ?? [];
  if (types.length === 1) filters.push(`type:${TYPE_MAP[types[0]!] ?? types[0]!}`);
  if (spec.venue) {
    const issn = normalizeIssn(spec.venue);
    if (issn && /\d{4}-\d{3}[\dX]/iu.test(spec.venue)) filters.push(`issn:${issn.slice(0, 4)}-${issn.slice(4)}`);
    else if (/^10\.\d{4,9}\//u.test(spec.venue)) filters.push(`prefix:${spec.venue.replace(/\/.*$/u, "")}`);
    else filters.push(`container-title:${spec.venue}`);
  }
  return filters;
}

/** notes that tell the caller which parts of the query Crossref could not apply */
function unapplied(spec: QuerySpec): string[] {
  const notes: string[] = [];
  if (spec.text) notes.push("Crossref text search is a fuzzy relevance query (it matches records containing the query words in any order); its totals and ranks are approximate, not a topic count");
  if (spec.match === "phrase") notes.push("phrase matching is not available on Crossref");
  if (spec.match === "boolean") notes.push("boolean operators are not available on Crossref: the words were sent as a plain query");
  if (spec.match === "words") notes.push("words mode runs as one plain Crossref query; the words may appear in any order");
  if (spec.searchIn === "fulltext") notes.push("Crossref has no full-text search: the query ran over the bibliographic metadata");
  if (spec.searchIn === "title") notes.push("applied to titles (query.title)");
  if (spec.yearFrom !== undefined || spec.yearTo !== undefined) notes.push("years are applied to the deposited publication date (from-pub-date / until-pub-date)");
  if ((spec.types?.length ?? 0) > 1) notes.push("Crossref takes one type per request; types not applied");
  if (spec.venue && normalizeIssn(spec.venue) === null) notes.push("venue applied as an exact container-title match");
  if (spec.oaOnly) notes.push("oa_only applied after the search: only records with a declared open licence are kept");
  return notes;
}

export interface CrossrefList {
  total: number | null;
  records: WorkRecord[];
  page: number;
  next_page: number | null;
  query_as_run: string | null;
  notes: string[];
}

export class CrossrefProvider {
  constructor(private readonly ctx: ProviderContext) {}

  async search(spec: QuerySpec, page: PageSpec): Promise<ProviderResult<CrossrefList>> {
    const search = searchParam(spec);
    if (!search && !spec.venue) return { status: state("crossref", "not_covered", "give a query or a venue"), data: null };
    const sort = page.sort === "relevance" ? "sort=score&order=desc" : page.sort === "cited" ? "sort=is-referenced-by-count&order=desc" : "sort=published&order=desc";
    const filters = filtersOf(spec);
    const params = [search, filters.length > 0 ? `filter=${filters.join(",")}` : null, sort, `rows=${page.perPage}`, `offset=${(page.page - 1) * page.perPage}`, `select=${LIST_SELECT}`].filter((x): x is string => x !== null);
    const url = `${this.ctx.cfg.baseUrls.crossref}/works?${params.join("&")}${mailto(this.ctx)}`;
    const result = await this.ctx.http.get("crossref", url, { ttlS: 6 * 3600, accept: "application/json" });
    const parsed = parseJson(result);
    if ("bad" in parsed) return { status: failureOrInvalid(result, "works list"), data: null };
    const message = (parsed.json as { message?: Json }).message ?? {};
    const items = (message.items as Json[] | undefined) ?? [];
    let records = items.map((item, i) => toRecord(item, (page.page - 1) * page.perPage + i + 1));
    if (spec.oaOnly) records = records.filter((r) => r.oa.is_oa === true);
    const total = typeof message["total-results"] === "number" ? message["total-results"] : null;
    const next = total !== null && page.page * page.perPage < total && page.page * page.perPage < 10_000 ? page.page + 1 : null;
    return {
      status: fromHttp(ok("crossref", records.length === 0 ? { status: "no_results" } : {}), result),
      data: { total, records, page: page.page, next_page: next, query_as_run: url.slice(this.ctx.cfg.baseUrls.crossref.length).replace(/&mailto=[^&]*$/u, ""), notes: unapplied(spec) },
    };
  }

  /**
   * One request per year (exact for filter-only queries such as a journal + year, approximate for text queries).
   * Longer ranges use one facet request, which Crossref documents as approximate.
   */
  async countByYear(spec: QuerySpec, yearFrom: number, yearTo: number): Promise<ProviderResult<{ total: number | null; by_year: Map<number, number>; approximate: boolean; method: string; query_as_run: string | null }>> {
    const search = searchParam(spec);
    if (!search && !spec.venue) return { status: state("crossref", "not_covered", "give a query or a venue"), data: null };
    const filters = filtersOf({ ...spec, yearFrom: undefined, yearTo: undefined });
    const years: number[] = [];
    for (let y = yearFrom; y <= yearTo; y += 1) years.push(y);
    const base = [search, filters.length > 0 ? `filter=${filters.join(",")}` : null].filter((x): x is string => x !== null);
    const urlFor = (extra: string) => `${this.ctx.cfg.baseUrls.crossref}/works?${[...base, extra].join("&")}${mailto(this.ctx)}`;
    const totalOf = (result: HttpResult, what: string): { total: number } | { status: SourceStatus } => {
      const parsed = parseJson(result);
      if ("bad" in parsed) return { status: failureOrInvalid(result, what) };
      const message = (parsed.json as { message?: Json }).message;
      return { total: typeof message?.["total-results"] === "number" ? (message["total-results"] as number) : 0 };
    };
    const byYear = new Map<number, number>();
    let queryAsRun: string | null = null;
    let requests = 0;
    let fromCache = 0;
    if (years.length <= MAX_YEAR_REQUESTS) {
      let total: number | null = null;
      for (const year of years) {
        const range = `from-pub-date:${year}-01-01,until-pub-date:${year}-12-31`;
        const filter = base.find((p) => p.startsWith("filter=")) ? `${base.find((p) => p.startsWith("filter="))},${range}` : `filter=${range}`;
        const url = `${this.ctx.cfg.baseUrls.crossref}/works?${[...base.filter((p) => !p.startsWith("filter=")), filter, "rows=0"].join("&")}${mailto(this.ctx)}`;
        const result = await this.ctx.http.get("crossref", url, { ttlS: 6 * 3600, accept: "application/json" });
        requests += 1;
        if (result.ok && result.from_cache) fromCache += 1;
        const got = totalOf(result, `count for ${year}`);
        if ("status" in got) return { status: got.status, data: null };
        byYear.set(year, got.total);
        total = (total ?? 0) + got.total;
        queryAsRun ??= url.slice(this.ctx.cfg.baseUrls.crossref.length).replace(/&mailto=[^&]*$/u, "");
      }
      return { status: ok("crossref", { cache: requests > 0 && fromCache === requests ? "hit" : "miss" }), data: { total, by_year: byYear, approximate: Boolean(spec.text), method: "one request per year, total-results", query_as_run: queryAsRun } };
    }
    const range = `from-pub-date:${yearFrom}-01-01,until-pub-date:${yearTo}-12-31`;
    const filter = base.find((p) => p.startsWith("filter=")) ? `${base.find((p) => p.startsWith("filter="))},${range}` : `filter=${range}`;
    const url = `${this.ctx.cfg.baseUrls.crossref}/works?${[...base.filter((p) => !p.startsWith("filter=")), filter, "rows=0", "facet=pub-year:*"].join("&")}${mailto(this.ctx)}`;
    const result = await this.ctx.http.get("crossref", url, { ttlS: 6 * 3600, accept: "application/json" });
    const parsed = parseJson(result);
    if ("bad" in parsed) return { status: failureOrInvalid(result, "year counts"), data: null };
    const message = (parsed.json as { message?: Json }).message ?? {};
    const facet = ((message.facets as Json | undefined)?.["pub-year"] ?? {}) as Json;
    for (const v of (facet.values as Json[] | undefined) ?? []) {
      if (typeof v.value === "string" && /^\d{4}$/u.test(v.value) && typeof v.count === "number") byYear.set(Number(v.value), v.count);
    }
    return {
      status: fromHttp(ok("crossref"), result),
      data: { total: typeof message["total-results"] === "number" ? message["total-results"] : null, by_year: byYear, approximate: true, method: "one facet request (Crossref marks facet counts as approximate)", query_as_run: url.slice(this.ctx.cfg.baseUrls.crossref.length).replace(/&mailto=[^&]*$/u, "") },
    };
  }

  /**
   * One work by DOI. The single-work route takes no `select` (it answers HTTP 400 to one), so the
   * whole record comes back: the deposited reference list and the `relation` block included.
   */
  async getWork(doi: string, withReferences: boolean): Promise<ProviderResult<{ record: WorkRecord; references: ReferenceLine[]; agency: string | null }>> {
    const contact = this.ctx.cfg.mailto ? `?mailto=${encodeURIComponent(this.ctx.cfg.mailto)}` : "";
    const url = `${this.ctx.cfg.baseUrls.crossref}/works/${encodeURIComponent(doi)}${contact}`;
    const result = await this.ctx.http.get("crossref", url, { ttlS: 24 * 3600, accept: "application/json" });
    const parsed = parseJson(result);
    if ("bad" in parsed) {
      // only a plain 404 means "no such work here" (the DOI may belong to another registration agency,
      // DataCite for arXiv preprints for example); a rejected request, a rate limit or a failed
      // connection is reported as what it is and never as "not found"
      if (result.ok === false && result.kind === "http_error" && result.status === 404) {
        const agency = await this.agency(doi);
        if (agency !== null) {
          const other = agency.id.toLowerCase() !== "crossref";
          return { status: state("crossref", "not_found", other ? `the DOI is registered with ${agency.label ?? AGENCY_NAME[agency.id.toLowerCase()] ?? agency.id}, not with Crossref; use OpenAlex or arXiv for it` : "Crossref lists no work with this DOI", { http_status: 404 }), data: null };
        }
      }
      return { status: failureOrInvalid(result, "work"), data: null };
    }
    const message = (parsed.json as { message?: Json }).message;
    if (!message) return { status: failureOrInvalid(result, "work"), data: null };
    return { status: fromHttp(ok("crossref"), result), data: { record: toRecord(message, null), references: withReferences ? referenceLines(message) : [], agency: "crossref" } };
  }

  async worksByDois(dois: string[]): Promise<ProviderResult<WorkRecord[]>> {
    if (dois.length === 0) return { status: ok("crossref"), data: [] };
    const url = `${this.ctx.cfg.baseUrls.crossref}/works?filter=${dois.map((d) => `doi:${d}`).join(",")}&rows=${dois.length}&select=${LIST_SELECT}${mailto(this.ctx)}`;
    const result = await this.ctx.http.get("crossref", url, { ttlS: 24 * 3600, accept: "application/json" });
    const parsed = parseJson(result);
    if ("bad" in parsed) return { status: failureOrInvalid(result, "works by DOI"), data: null };
    const message = (parsed.json as { message?: Json }).message ?? {};
    const byDoi = new Map<string, WorkRecord>();
    for (const item of (message.items as Json[] | undefined) ?? []) {
      const record = toRecord(item, null);
      if (record.doi) byDoi.set(record.doi, record);
    }
    const ordered = dois.map((d) => byDoi.get(d)).filter((r): r is WorkRecord => r !== undefined);
    const missing = dois.length - ordered.length;
    return { status: fromHttp(ok("crossref", missing > 0 ? { message: `${missing} of ${dois.length} DOIs are not in Crossref and were skipped` } : {}), result), data: ordered };
  }

  /** Which registration agency holds a DOI ({ id, label } as the agency route names it), or null when it cannot be told. */
  async agency(doi: string): Promise<{ id: string; label: string | null } | null> {
    const contact = this.ctx.cfg.mailto ? `?mailto=${encodeURIComponent(this.ctx.cfg.mailto)}` : "";
    const url = `${this.ctx.cfg.baseUrls.crossref}/works/${encodeURIComponent(doi)}/agency${contact}`;
    const result = await this.ctx.http.get("crossref", url, { ttlS: 24 * 3600, accept: "application/json" });
    const parsed = parseJson(result);
    if ("bad" in parsed) return null;
    const agency = (parsed.json as { message?: Json }).message?.agency as Json | undefined;
    return typeof agency?.id === "string" ? { id: agency.id, label: text(agency.label) } : null;
  }
}
