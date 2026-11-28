/**
 * Unit tests of the optional discovery feature: identifiers, merging, resource links, the HTTP
 * gateway (pacing, retries, provider-wide cool-down, cache) and the three providers, driven by a
 * fake `fetch` with a fake clock. No test opens a network connection; every fixture is invented here.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse as parsePath, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { COUNT_LIMITATIONS, createDiscovery, type DiscoveryDeps } from "../src/discovery/aggregate.js";
import { ResponseCache } from "../src/discovery/cache.js";
import { canonicalPath, parseDiscoveryConfig } from "../src/discovery/config.js";
import { HttpGateway, MAX_AUTO_RETRY_WAIT_S, MAX_BODY_BYTES, MIN_INTERVAL_MS, cacheKey, retryAfterSeconds, type HttpEnv } from "../src/discovery/http.js";
import { normalizeDoi, normalizeIssn, parseArxivRef, parseOpenAlexRef, parseRef, titleKey, yearOf } from "../src/discovery/ids.js";
import { doiStem, mergeRecords, titleJoinable } from "../src/discovery/merge.js";
import { abstractFromInverted, OpenAlexProvider } from "../src/discovery/providers/openalex.js";
import { ArxivProvider, MAX_YEAR_REQUESTS, parseFeed } from "../src/discovery/providers/arxiv.js";
import { CrossrefProvider, referenceLines } from "../src/discovery/providers/crossref.js";
import { extractResources, isOpenLicense, stripMarkup } from "../src/discovery/resources.js";
import type { WorkRecord } from "../src/discovery/types.js";

// ------------------------------------------------------------------ helpers

interface Call {
  url: string;
  headers: Record<string, string> | undefined;
  /** what the gateway asked the HTTP library to do with redirects */
  redirect: RequestRedirect | undefined;
  /** the deadline of the call (covers every request of it) */
  signal: AbortSignal | undefined;
}

interface Harness {
  calls: Call[];
  clock: number;
  slept: number[];
  env: HttpEnv;
  respond(handler: (url: string) => Response | Promise<Response>): void;
}

function harness(): Harness {
  const h: Harness = {
    calls: [],
    clock: 1_700_000_000_000,
    slept: [],
    env: {},
    respond() {},
  };
  let handler: (url: string) => Response | Promise<Response> = () => new Response("unset", { status: 500 });
  h.respond = (next) => {
    handler = next;
  };
  h.env = {
    now: () => h.clock,
    sleep: async (ms) => {
      h.slept.push(ms);
      h.clock += ms;
    },
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      h.calls.push({ url, headers: (init?.headers as Record<string, string> | undefined) ?? undefined, redirect: init?.redirect, signal: init?.signal ?? undefined });
      return handler(url);
    }) as typeof fetch,
  };
  return h;
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

type Config = ReturnType<typeof parseDiscoveryConfig>["config"];

function config(extra: Partial<Config> = {}): Config {
  const { config: base } = parseDiscoveryConfig({}, "C:/cache");
  return { ...base, network: ["openalex", "crossref", "arxiv"], ...extra };
}

function discoveryWith(h: Harness, cfg = config()): ReturnType<typeof createDiscovery> {
  const deps: DiscoveryDeps = { cfg, httpEnv: h.env, cache: null, now: () => new Date(h.clock) };
  return createDiscovery(deps);
}

const ctxOf = (h: Harness, cfg = config()) => ({ http: new HttpGateway(cfg, null, h.env), cfg, now: () => new Date(h.clock) });

/** a small record builder for merge tests */
function rec(source: WorkRecord["source"]["source"], fields: Partial<WorkRecord>): WorkRecord {
  return {
    key: "",
    title: "A study of tracking",
    year: 2021,
    date: null,
    type: "article",
    authors: [{ name: "Ada Lovelace" }],
    venue: null,
    volume: null,
    issue: null,
    pages: null,
    publisher: null,
    doi: null,
    dois: [],
    arxiv_id: null,
    arxiv_version: null,
    openalex_id: null,
    abstract: null,
    keywords: [],
    language: null,
    cited_by_count: null,
    reference_count: null,
    is_retracted: null,
    oa: { is_oa: null, status: null },
    oa_sources: [],
    declared_licenses: [],
    resources: [],
    landing_url: null,
    rank: null,
    score: null,
    source: { source, id: "x", url: null, raw_type: null },
    ...fields,
  };
}

const work = (id: string, title: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: `https://openalex.org/${id}`,
  doi: `https://doi.org/10.1000/${id.toLowerCase()}`,
  title,
  publication_year: 2021,
  publication_date: "2021-06-01",
  type: "article",
  authorships: [{ raw_author_name: "Ada Lovelace", author: { display_name: "Ada Lovelace", given: "Ada", family: "Lovelace" } }],
  primary_location: { landing_page_url: `https://doi.org/10.1000/${id.toLowerCase()}`, source: { display_name: "Journal of Tests" } },
  best_oa_location: null,
  open_access: { is_oa: false, oa_status: "closed" },
  locations: [{ is_oa: false, landing_page_url: `https://doi.org/10.1000/${id.toLowerCase()}`, pdf_url: null, license: null, version: "publishedVersion", doi: `https://doi.org/10.1000/${id.toLowerCase()}` }],
  keywords: [{ display_name: "tracking" }],
  cited_by_count: 3,
  referenced_works_count: 7,
  is_retracted: false,
  language: "en",
  ids: { openalex: `https://openalex.org/${id}` },
  biblio: { volume: "1", issue: "2", first_page: "3", last_page: "4" },
  ...extra,
});

const feed = (entries: string, total: number) => `<?xml version='1.0' encoding='UTF-8'?>
<feed xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/" xmlns:arxiv="http://arxiv.org/schemas/atom" xmlns="http://www.w3.org/2005/Atom">
  <opensearch:totalResults>${total}</opensearch:totalResults>
${entries}
</feed>`;

const atom = (body: string) => new Response(body, { status: 200, headers: { "content-type": "application/atom+xml" } });

const entry = (id: string, title: string, extra = ""): string => `  <entry>
    <id>http://arxiv.org/abs/${id}</id>
    <title>${title}</title>
    <updated>2021-06-01T00:00:00Z</updated>
    <link href="http://arxiv.org/abs/${id}" rel="alternate" type="text/html"/>
    <link href="http://arxiv.org/pdf/${id}" rel="related" type="application/pdf" title="pdf"/>
    <summary>An abstract about tracking.</summary>
    <category term="cs.CV" scheme="http://arxiv.org/schemas/atom"/>
    <published>2021-05-01T00:00:00Z</published>
    <author><name>Ada Lovelace</name></author>
    <author><name>Grace Hopper</name></author>${extra}
  </entry>`;

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// ------------------------------------------------------------------ identifiers

describe("identifiers", () => {
  it("normalises DOI spellings and refuses non-DOIs", () => {
    expect(normalizeDoi("10.1109/ICIP.2016.7533003")).toBe("10.1109/icip.2016.7533003");
    expect(normalizeDoi("https://doi.org/10.1109/ICIP.2016.7533003")).toBe("10.1109/icip.2016.7533003");
    expect(normalizeDoi("doi:10.1109/ICIP.2016.7533003")).toBe("10.1109/icip.2016.7533003");
    expect(normalizeDoi("10.1109%2Ficip.2016.7533003")).toBe("10.1109/icip.2016.7533003");
    expect(normalizeDoi("(10.1000/abc.123).")).toBe("10.1000/abc.123");
    expect(normalizeDoi("arXiv:1602.00763")).toBeNull();
    expect(normalizeDoi("")).toBeNull();
  });

  it("reads arXiv ids with and without version, from ids, URLs and DataCite DOIs", () => {
    expect(parseArxivRef("1602.00763")).toEqual({ id: "1602.00763", version: null });
    expect(parseArxivRef("arXiv:1602.00763v2")).toEqual({ id: "1602.00763", version: 2 });
    expect(parseArxivRef("https://arxiv.org/abs/1602.00763v3")).toEqual({ id: "1602.00763", version: 3 });
    expect(parseArxivRef("https://arxiv.org/pdf/1602.00763v2")).toEqual({ id: "1602.00763", version: 2 });
    expect(parseArxivRef("10.48550/arXiv.1602.00763")).toEqual({ id: "1602.00763", version: null });
    expect(parseArxivRef("cs/0112017v1")).toEqual({ id: "cs/0112017", version: 1 });
    expect(parseArxivRef("not an id")).toBeNull();
  });

  it("classifies a reference and keeps its DOI / arXiv / OpenAlex parts", () => {
    expect(parseRef("10.1109/icip.2016.7533003")).toMatchObject({ kind: "doi", doi: "10.1109/icip.2016.7533003" });
    expect(parseRef("https://openalex.org/W2252355370")).toMatchObject({ kind: "openalex", openalex: "W2252355370" });
    expect(parseRef("w2252355370")).toMatchObject({ kind: "openalex", openalex: "W2252355370" });
    expect(parseRef("https://doi.org/10.48550/arxiv.1602.00763")).toMatchObject({ kind: "arxiv", arxiv: { id: "1602.00763", version: null } });
    expect(parseRef("https://example.com/paper")).toEqual({ kind: "unknown", doi: null, arxiv: null, openalex: null });
    expect(parseOpenAlexRef("https://api.openalex.org/works/W123")).toBe("W123");
  });

  it("builds title keys without case, diacritics or punctuation, and keeps Chinese", () => {
    expect(titleKey("Simple Online and Realtime Tracking!")).toBe("simpleonlineandrealtimetracking");
    expect(titleKey("Déjà Vu: A Study")).toBe(titleKey("deja vu a study"));
    expect(titleKey("基于深度学习的多目标跟踪综述")).toBe("基于深度学习的多目标跟踪综述");
    expect(titleKey("")).toBe("");
  });

  it("reads years and ISSNs", () => {
    expect(yearOf(2021)).toBe(2021);
    expect(yearOf("2021-06-01T00:00:00Z")).toBe(2021);
    expect(yearOf("unknown")).toBeNull();
    expect(yearOf(99)).toBeNull();
    expect(normalizeIssn("1000-1234")).toBe("10001234");
    expect(normalizeIssn("1000123X")).toBe("1000123X");
    expect(normalizeIssn("abc")).toBeNull();
  });
});

// ------------------------------------------------------------------ merging

describe("joining records across sources", () => {
  it("joins records that share a DOI and keeps the richest one as primary", () => {
    const merged = mergeRecords([
      rec("crossref", { dois: ["10.1000/a"], doi: "10.1000/a", title: "Deep tracking of objects", cited_by_count: 9 }),
      rec("openalex", { dois: ["10.1000/a"], doi: "10.1000/a", title: "Deep tracking of objects", abstract: "An abstract.", cited_by_count: 12 }),
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.match_basis).toEqual(["doi"]);
    expect(merged[0]!.record.abstract).toBe("An abstract.");
    expect(merged[0]!.record.cited_by_count).toBe(12);
    expect(merged[0]!.sources.map((s) => s.source)).toEqual(["openalex", "crossref"]);
    expect(merged[0]!.possible_same_work).toEqual([]);
  });

  it("joins the arXiv preprint with the OpenAlex work that states the arXiv id", () => {
    const merged = mergeRecords([
      rec("arxiv", { arxiv_id: "1602.00763", arxiv_version: 2, dois: ["10.48550/arxiv.1602.00763"], title: "Simple online and realtime tracking", oa: { is_oa: true, status: "preprint" } }),
      rec("openalex", { arxiv_id: "1602.00763", dois: ["10.1109/icip.2016.7533003", "10.48550/arxiv.1602.00763"], doi: "10.1109/icip.2016.7533003", title: "Simple online and realtime tracking" }),
    ]);
    expect(merged).toHaveLength(1);
    expect([...merged[0]!.match_basis].sort()).toEqual(["arxiv_id", "doi"]);
    expect(merged[0]!.arxiv_id).toBe("1602.00763");
    expect(merged[0]!.arxiv_version).toBe(2);
    // DOIs in the order of the leading record (OpenAlex here): its own first, then the others
    expect(merged[0]!.dois).toEqual(["10.1109/icip.2016.7533003", "10.48550/arxiv.1602.00763"]);
  });

  it("joins a preprint with the published article only when the preprint states the published DOI", () => {
    const merged = mergeRecords([
      rec("arxiv", { arxiv_id: "2001.00001", dois: ["10.48550/arxiv.2001.00001", "10.1000/z"], title: "Learning to track everything at once", year: 2020 }),
      rec("crossref", { dois: ["10.1000/z"], doi: "10.1000/z", title: "Learning to track everything at once", year: 2020 }),
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.match_basis).toEqual(["doi"]);
  });

  it("treats version DOIs of one preprint as one family", () => {
    expect(doiStem("10.36227/techrxiv.1.v2")).toEqual({ stem: "10.36227/techrxiv.1", versioned: true });
    expect(doiStem("10.21203/rs.3.rs-1/v1")).toEqual({ stem: "10.21203/rs.3.rs-1", versioned: true });
    expect(doiStem("10.1000/a.v1b")).toEqual({ stem: "10.1000/a.v1b", versioned: false });
    const merged = mergeRecords([
      rec("crossref", { dois: ["10.36227/t.1"], doi: "10.36227/t.1", title: "A preprint about tracking methods" }),
      rec("crossref", { dois: ["10.36227/t.1.v2"], doi: "10.36227/t.1.v2", title: "A preprint about tracking methods" }),
      rec("crossref", { dois: ["10.36227/t.1.v1"], doi: "10.36227/t.1.v1", title: "A preprint about tracking methods" }),
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.match_basis).toEqual(["doi_version"]);
  });

  it("never joins or hides records by title: equal title, year and first author only cross-reference them", () => {
    const preprint = rec("arxiv", { dois: ["10.48550/arxiv.2001.00001"], arxiv_id: "2001.00001", title: "Learning to track everything at once", year: 2020 });
    const published = rec("crossref", { dois: ["10.1000/z"], doi: "10.1000/z", title: "Learning to track everything at once", year: 2020 });
    const merged = mergeRecords([preprint, published]);
    expect(merged).toHaveLength(2);
    expect(merged[0]!.match_basis).toEqual([]);
    expect(merged[0]!.possible_same_work).toEqual([{ title: "Learning to track everything at once", year: 2020, doi: "10.1000/z", arxiv_id: null, openalex_id: null, sources: [published.source] }]);
    expect(merged[1]!.possible_same_work.map((p) => p.arxiv_id)).toEqual(["2001.00001"]);
    expect(titleJoinable(preprint, published)).toBe(true);

    // a different first author, a different year or the same source: not even a cross-reference
    expect(titleJoinable(preprint, rec("crossref", { ...published, authors: [{ name: "Grace Hopper" }] }))).toBe(false);
    expect(titleJoinable(preprint, rec("crossref", { ...published, year: 2018 }))).toBe(false);
    expect(titleJoinable(published, rec("crossref", { dois: ["10.1000/y"], doi: "10.1000/y" }))).toBe(false);
    expect(titleJoinable(preprint, rec("crossref", { ...published, title: "Learning to track everything" }))).toBe(false);
    // joined groups list their members in source-priority order whatever the input order
    const richFirst = mergeRecords([published, rec("openalex", { dois: ["10.1000/z"], doi: "10.1000/z", title: "Learning to track everything at once", year: 2020 })]);
    expect(richFirst).toHaveLength(1);
    expect(richFirst[0]!.sources.map((s) => s.source)).toEqual(["openalex", "crossref"]);
    expect(richFirst[0]!.record.source.source).toBe("openalex");
  });
});

// ------------------------------------------------------------------ resources and licences

describe("resource links and licences", () => {
  it("extracts and classifies links stated by the paper, without judging them", () => {
    const found = extractResources([
      {
        text: "Code: https://github.com/org/repo. Weights are at https://huggingface.co/org/model and data at https://huggingface.co/datasets/org/data; see https://org.github.io/project/",
        declared_in: "abstract",
      },
      { text: "Accepted. Code at https://gitlab.com/a/b/tree/main", declared_in: "comment" },
    ]);
    expect(found.map((r) => [r.kind, r.url, r.declared_in])).toEqual([
      ["code", "https://github.com/org/repo", "abstract"],
      ["code", "https://gitlab.com/a/b/tree/main", "comment"],
      ["model_weights", "https://huggingface.co/org/model", "abstract"],
      ["dataset", "https://huggingface.co/datasets/org/data", "abstract"],
      ["project_page", "https://org.github.io/project/", "abstract"],
    ]);
  });

  it("ignores publisher, DOI, arXiv and social links", () => {
    const found = extractResources([
      { text: "See https://doi.org/10.1000/x, https://arxiv.org/abs/2001.00001, https://openreview.net/forum?id=abc, https://twitter.com/status/1 and https://github.com/justauser.", declared_in: "abstract" },
    ]);
    expect(found).toEqual([]);
  });

  it("cleans trailing punctuation and unbalanced brackets", () => {
    const found = extractResources([{ text: "(code: https://github.com/a/b). Data at https://zenodo.org/record/1, too.", declared_in: "abstract" }]);
    expect(found.map((r) => r.url)).toEqual(["https://github.com/a/b", "https://zenodo.org/record/1"]);
  });

  it("recognises open licences and strips Crossref markup", () => {
    expect(isOpenLicense("http://creativecommons.org/licenses/by/4.0/")).toBe(true);
    expect(isOpenLicense("https://creativecommons.org/publicdomain/zero/1.0/")).toBe(true);
    expect(isOpenLicense("cc-by-nc-nd")).toBe(true);
    expect(isOpenLicense("http://onlinelibrary.wiley.com/termsAndConditions")).toBe(false);
    expect(isOpenLicense(null)).toBe(false);
    expect(stripMarkup("<jats:p>We <jats:italic>track</jats:italic> objects &amp; report&nbsp;<sub>2</sub> results.</jats:p>")).toBe("We track objects & report 2 results.");
    expect(stripMarkup("")).toBeNull();
  });
});

// ------------------------------------------------------------------ HTTP gateway

describe("HTTP gateway", () => {
  it("reads Retry-After and hashes cache keys", () => {
    expect(retryAfterSeconds("120", 0)).toBe(120);
    expect(retryAfterSeconds("Thu, 01 Jan 1970 00:02:00 GMT", 0)).toBe(120);
    expect(retryAfterSeconds(null, 0)).toBeNull();
    expect(retryAfterSeconds("soon", 0)).toBeNull();
    expect(cacheKey("arxiv", "https://x")).toHaveLength(40);
    expect(cacheKey("arxiv", "https://x")).not.toBe(cacheKey("openalex", "https://x"));
  });

  it("returns the body, sends the user agent and no key unless asked", async () => {
    const h = harness();
    h.respond(() => json({ ok: 1 }));
    const result = await new HttpGateway(config({ openalexKey: "secret-key" }), null, h.env).get("openalex", "https://api.openalex.org/works?x=1", { ttlS: 60, accept: "application/json" });
    expect(result.ok).toBe(true);
    if (result.ok) expect(JSON.parse(result.body)).toEqual({ ok: 1 });
    expect(h.calls[0]!.headers?.["user-agent"]).toContain("x-literature-mcp");
    expect(h.calls[0]!.headers?.["authorization"]).toBeUndefined();
    const keyed = await new HttpGateway(config({ openalexKey: "secret-key" }), null, h.env).get("openalex", "https://api.openalex.org/works?x=2", { ttlS: 60, accept: "application/json", auth: "openalex" });
    expect(h.calls[1]!.headers?.["authorization"]).toBe("Bearer secret-key");
    // the key is never part of a failure message or of the result
    expect(JSON.stringify(keyed)).not.toContain("secret-key");
  });

  it("waits one auto-retry after a short announced pause on 429, then gives up with the wait time", async () => {
    const h = harness();
    let n = 0;
    h.respond(() => (++n === 1 ? json({ message: "slow down" }, 429, { "retry-after": "1" }) : json({ ok: true })));
    const gateway = new HttpGateway(config(), null, h.env);
    const first = await gateway.get("crossref", "https://api.crossref.org/works?a=1", { ttlS: 60, accept: "application/json" });
    expect(first.ok).toBe(true);
    expect(h.calls).toHaveLength(2);
    expect(h.slept[0]).toBe(1050);

    h.respond(() => json({ reason: "daily_budget" }, 429, { "retry-after": "3600" }));
    const second = await gateway.get("crossref", "https://api.crossref.org/works?a=2", { ttlS: 60, accept: "application/json" });
    expect(second).toMatchObject({ ok: false, kind: "rate_limited", status: 429, retry_after_s: 3600 });
    expect(h.calls).toHaveLength(3);
    expect(MAX_AUTO_RETRY_WAIT_S).toBeLessThan(3);
  });

  it("retries a 5xx once, then reports http_error; 4xx is never retried", async () => {
    const h = harness();
    let n = 0;
    h.respond(() => (++n === 1 ? new Response("bad gateway", { status: 502 }) : json({ ok: true })));
    expect((await new HttpGateway(config(), null, h.env).get("arxiv", "https://export.arxiv.org/api/query?a=1", { ttlS: 60, accept: "*/*" })).ok).toBe(true);
    expect(h.calls).toHaveLength(2);
    // the retry waits 0.6 s, and is then paced like any arXiv request: 3.2 s after the first in all
    expect(h.slept.slice(0, 2)).toEqual([600, 2600]);
    expect(h.clock - 1_700_000_000_000).toBe(3200);
    n = 0;
    h.respond(() => new Response("down", { status: 503 }));
    const result = await new HttpGateway(config(), null, h.env).get("arxiv", "https://export.arxiv.org/api/query?a=2", { ttlS: 60, accept: "*/*" });
    expect(result).toMatchObject({ ok: false, kind: "http_error", status: 503 });
    expect(h.calls).toHaveLength(4);
    h.respond(() => new Response("Resource not found.", { status: 404 }));
    const notFound = await new HttpGateway(config(), null, h.env).get("arxiv", "https://export.arxiv.org/api/query?a=3", { ttlS: 60, accept: "*/*" });
    expect(notFound).toMatchObject({ ok: false, kind: "http_error", status: 404 });
    expect(h.calls).toHaveLength(5);
  });

  it("names timeouts, network failures and oversized answers", async () => {
    const h = harness();
    const timeout = new Error("The operation was aborted due to timeout");
    timeout.name = "TimeoutError";
    h.respond(() => Promise.reject(timeout));
    expect(await new HttpGateway(config(), null, h.env).get("openalex", "https://api.openalex.org/works?t=1", { ttlS: 60, accept: "*/*" })).toMatchObject({ ok: false, kind: "timeout" });
    h.respond(() => Promise.reject(new TypeError("fetch failed")));
    expect(await new HttpGateway(config(), null, h.env).get("openalex", "https://api.openalex.org/works?t=2", { ttlS: 60, accept: "*/*" })).toMatchObject({ ok: false, kind: "network" });
    h.respond(() => new Response("x".repeat(MAX_BODY_BYTES + 1024), { status: 200 }));
    expect(await new HttpGateway(config(), null, h.env).get("openalex", "https://api.openalex.org/works?t=3", { ttlS: 60, accept: "*/*" })).toMatchObject({ ok: false, kind: "too_large" });
  });

  it("follows a redirect only to the same origin, and never to another host", async () => {
    const h = harness();
    const OFFICIAL = "https://api.openalex.org";
    const away: Array<[string, string]> = [
      ["a private address", "http://192.168.1.10/admin"],
      ["the cloud metadata service", "http://169.254.169.254/latest/meta-data/iam/security-credentials/"],
      ["loopback", "http://127.0.0.1:8080/x"],
      ["another site", "https://elsewhere.example/works"],
      ["the same host on another port", "https://api.openalex.org:8443/works"],
      ["the same host without encryption", "http://api.openalex.org/works"],
    ];
    h.respond((url) => {
      if (url === `${OFFICIAL}/a`) return new Response(null, { status: 302, headers: { location: "/b" } });
      if (url === `${OFFICIAL}/b`) return json({ where: "b" });
      if (url === `${OFFICIAL}/chain`) return new Response(null, { status: 301, headers: { location: `${OFFICIAL}/a` } });
      if (url === `${OFFICIAL}/loop`) return new Response(null, { status: 302, headers: { location: `${OFFICIAL}/loop` } });
      if (url === `${OFFICIAL}/lost`) return new Response(null, { status: 302 });
      const label = new URL(url).pathname.slice(1);
      const found = away.find(([name]) => encodeURIComponent(name) === label);
      return found ? new Response(null, { status: 302, headers: { location: found[1]! } }) : new Response("an answer from inside the network", { status: 200 });
    });
    const gateway = new HttpGateway(config(), null, h.env);
    const options = { ttlS: 60, accept: "application/json" };
    // same origin: followed (also down a chain), and the redirected request is paced like any other
    for (const [path, expected] of [
      ["/a", ["/a", "/b"]],
      ["/chain", ["/chain", "/a", "/b"]],
    ] as const) {
      const before = h.calls.length;
      expect(await gateway.get("openalex", `${OFFICIAL}${path}`, options)).toMatchObject({ ok: true, body: JSON.stringify({ where: "b" }) });
      expect(h.calls.slice(before).map((call) => new URL(call.url).pathname)).toEqual(expected);
    }
    expect(h.slept.every((ms) => ms === MIN_INTERVAL_MS.openalex)).toBe(true);
    // any other origin: the answer is a failure that names the status, and nothing else is requested
    const results: unknown[] = [];
    for (const [label] of away) {
      const before = h.calls.length;
      const result = await gateway.get("openalex", `${OFFICIAL}/${encodeURIComponent(label)}`, options);
      expect(result, label).toMatchObject({ ok: false, kind: "http_error", status: 302, message: expect.stringContaining("not followed") });
      expect(h.calls, label).toHaveLength(before + 1);
      results.push(result);
    }
    expect(JSON.stringify(results)).not.toContain("an answer from inside the network");
    // a redirect loop, and a redirect without a target
    const loops = await gateway.get("openalex", `${OFFICIAL}/loop`, options);
    expect(loops).toMatchObject({ ok: false, kind: "http_error", status: 302, message: expect.stringContaining("more than 3 redirects") });
    expect(await gateway.get("openalex", `${OFFICIAL}/lost`, options)).toMatchObject({ ok: false, kind: "http_error", status: 302, message: expect.stringContaining("without a target") });
    // the library was never asked to follow anything, and every request of a call shared one deadline
    expect(h.calls.every((call) => call.redirect === "manual")).toBe(true);
    expect(new Set(h.calls.slice(0, 5).map((call) => call.signal)).size).toBe(2);
  });

  it("a source that stops sending before the answer is complete is a timeout, not a cut-off answer", async () => {
    const h = harness();
    h.respond(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.error(Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }));
            },
          }),
          { status: 200 },
        ),
    );
    const result = await new HttpGateway(config({ timeoutMs: 5000 }), null, h.env).get("crossref", "https://api.crossref.org/works?slow=1", { ttlS: 60, accept: "application/json" });
    expect(result).toMatchObject({ ok: false, kind: "timeout", status: 200, message: "crossref did not answer within 5 seconds" });
    expect(h.calls[0]!.signal).toBeInstanceOf(AbortSignal);
  });

  it("keeps arXiv, Crossref and OpenAlex requests apart by the rules of each API", async () => {
    const h = harness();
    h.respond(() => new Response("<feed/>", { status: 200 }));
    const gateway = new HttpGateway(config(), null, h.env);
    await Promise.all([gateway.get("arxiv", "https://export.arxiv.org/api/query?i=1", { ttlS: 60, accept: "*/*" }), gateway.get("arxiv", "https://export.arxiv.org/api/query?i=2", { ttlS: 60, accept: "*/*" }), gateway.get("arxiv", "https://export.arxiv.org/api/query?i=3", { ttlS: 60, accept: "*/*" })]);
    expect(h.calls).toHaveLength(3);
    expect(h.slept).toEqual([MIN_INTERVAL_MS.arxiv, MIN_INTERVAL_MS.arxiv]);
    h.calls.length = 0;
    h.slept.length = 0;
    await Promise.all([gateway.get("crossref", "https://api.crossref.org/works?i=1", { ttlS: 60, accept: "*/*" }), gateway.get("openalex", "https://api.openalex.org/works?i=1", { ttlS: 60, accept: "*/*" })]);
    expect(h.calls).toHaveLength(2);
    expect(h.slept).toEqual([]);
  });

  it("pauses the WHOLE provider after a rate limit, and only that provider", async () => {
    const h = harness();
    const dir = mkdtempSync(join(tmpdir(), "x-lit-disco-cache-"));
    tempDirs.push(dir);
    const cache = new ResponseCache(join(dir, "discovery"), () => h.clock);
    let limited = true;
    h.respond((url) => (url.includes("a=limited") && limited ? json({ reason: "daily_budget" }, 429, { "retry-after": "900" }) : json({ ok: true })));
    const gateway = new HttpGateway(config(), cache, h.env);
    expect(await gateway.get("openalex", "https://api.openalex.org/works?a=limited", { ttlS: 60, accept: "application/json" })).toMatchObject({ ok: false, kind: "rate_limited", retry_after_s: 900 });
    // another address of the same provider is not sent while the cool-down lasts
    const paused = await gateway.get("openalex", "https://api.openalex.org/works/doi:10.1000/x", { ttlS: 60, accept: "application/json" });
    expect(paused).toMatchObject({ ok: false, kind: "rate_limited", retry_after_s: 900 });
    expect(h.calls).toHaveLength(1);
    expect((paused as { message: string }).message).toContain("not sent");
    // the cool-down survives a restart: it is on disk, and holds only public facts
    expect(await new ResponseCache(join(dir, "discovery"), () => h.clock).cooldown("openalex")).toMatchObject({ http_status: 429, retry_after_s: 900 });
    // another provider is not affected
    expect((await gateway.get("crossref", "https://api.crossref.org/works?rows=0", { ttlS: 60, accept: "application/json" })).ok).toBe(true);
    expect(h.calls).toHaveLength(2);
    // the cool-down lasts as long as announced (capped) and ends
    limited = false;
    h.clock += 899_000;
    expect(await gateway.get("openalex", "https://api.openalex.org/works?a=limited", { ttlS: 60, accept: "application/json" })).toMatchObject({ ok: false, kind: "rate_limited" });
    h.clock += 2_000;
    expect((await gateway.get("openalex", "https://api.openalex.org/works?a=limited", { ttlS: 60, accept: "application/json" })).ok).toBe(true);
    expect(h.calls).toHaveLength(3);
  });

  it("a 429 without a wait pauses the provider for a short while and is retried once when the wait is short", async () => {
    const h = harness();
    const dir = mkdtempSync(join(tmpdir(), "x-lit-disco-cache-"));
    tempDirs.push(dir);
    const cache = new ResponseCache(join(dir, "discovery"), () => h.clock);
    let n = 0;
    h.respond(() => (++n <= 2 ? json({ message: "slow down" }, 429) : json({ ok: true })));
    const gateway = new HttpGateway(config(), cache, h.env);
    // no Retry-After: 30 seconds of cool-down, no automatic retry
    expect(await gateway.get("arxiv", "https://export.arxiv.org/api/query?a=1", { ttlS: 60, accept: "*/*" })).toMatchObject({ ok: false, kind: "rate_limited", retry_after_s: null });
    expect(n).toBe(1);
    h.clock += 31_000;
    expect(await gateway.get("arxiv", "https://export.arxiv.org/api/query?a=2", { ttlS: 60, accept: "*/*" })).toMatchObject({ ok: false, kind: "rate_limited" });
    expect(n).toBe(2);
    h.clock += 31_000;
    expect((await gateway.get("arxiv", "https://export.arxiv.org/api/query?a=3", { ttlS: 60, accept: "*/*" })).ok).toBe(true);
    expect(n).toBe(3);
  });

  it("answers repeated requests from the cache and says so", async () => {
    const h = harness();
    const dir = mkdtempSync(join(tmpdir(), "x-lit-disco-cache-"));
    tempDirs.push(dir);
    let n = 0;
    h.respond(() => json({ n: ++n }));
    const provider = new OpenAlexProvider({ http: new HttpGateway(config(), new ResponseCache(join(dir, "discovery"), () => h.clock), h.env), cfg: config(), now: () => new Date(h.clock) });
    const first = await provider.getWork({ doi: "10.1000/a" });
    expect(first.data!.raw.n).toBe(1);
    expect(first.status.cache).toBe("miss");
    const second = await provider.getWork({ doi: "10.1000/a" });
    expect(second.data!.raw.n).toBe(1);
    expect(second.status.cache).toBe("hit");
    expect(h.calls).toHaveLength(1);
    h.clock += 25 * 3600 * 1000;
    const third = await provider.getWork({ doi: "10.1000/a" });
    expect(third.data!.raw.n).toBe(2);
    expect(third.status.cache).toBe("miss");
  });
});

// ------------------------------------------------------------------ providers

describe("OpenAlex provider", () => {
  it("rebuilds an abstract from the inverted index and glues split addresses", () => {
    expect(abstractFromInverted({ Despite: [0], growing: [1], interest: [2] })).toBe("Despite growing interest");
    const glued = abstractFromInverted({ Code: [0], "is": [1], at: [2], "https://": [3], "github.": [4], "com/": [5], "org/": [6], "repo.": [7], Results: [8], follow: [9] })!;
    expect(glued).toBe("Code is at https://github.com/org/repo Results follow");
    expect(abstractFromInverted(null)).toBeNull();
    expect(abstractFromInverted({})).toBeNull();
  });

  it("searches with the title/abstract/keywords phrase search and maps works", async () => {
    const h = harness();
    h.respond((url) => {
      expect(url).toContain("search.title_abstract_keywords=%22multi-object+tracking%22");
      expect(url).toContain("filter=from_publication_date:2020-01-01,to_publication_date:2022-12-31,is_oa:true");
      expect(url).toContain("page=1&per_page=5");
      return json({ meta: { count: 2, cost_usd: 0.001, x_query: { oql: "get works about (stemmed \"multi-object tracking\")" } }, results: [work("W1", "TrackFormer"), work("W2", "MOTS", { open_access: { is_oa: true, oa_status: "green" }, best_oa_location: { landing_page_url: "http://arxiv.org/abs/2001.00002", pdf_url: "https://arxiv.org/pdf/2001.00002", license: null, version: "submittedVersion", is_oa: true }, ids: { openalex: "https://openalex.org/W2", arxiv: "https://arxiv.org/abs/2001.00002" }, locations: [{ is_oa: true, landing_page_url: "http://arxiv.org/abs/2001.00002", pdf_url: "https://arxiv.org/pdf/2001.00002", license: null, version: "submittedVersion", doi: "https://doi.org/10.48550/arxiv.2001.00002" }] })] });
    });
    const result = await new OpenAlexProvider(ctxOf(h)).search({ text: "multi-object tracking", match: "phrase", searchIn: "default", yearFrom: 2020, yearTo: 2022, oaOnly: true }, { page: 1, perPage: 5, sort: "relevance" });
    expect(result.status).toEqual({ source: "openalex", status: "ok", cache: "miss" });
    expect(result.data!.total).toBe(2);
    expect(result.data!.query_as_run).toContain("stemmed");
    expect(result.data!.records.map((r) => [r.title, r.rank, r.doi])).toEqual([
      ["TrackFormer", 1, "10.1000/w1"],
      ["MOTS", 2, "10.1000/w2"],
    ]);
    expect(result.data!.records[0]!.oa).toEqual({ is_oa: false, status: "closed" });
    expect(result.data!.records[0]!.venue).toBe("Journal of Tests");
    expect(result.data!.records[0]!.pages).toBe("3-4");
    const second = result.data!.records[1]!;
    expect(second.arxiv_id).toBe("2001.00002");
    expect(second.dois).toEqual(["10.1000/w2", "10.48550/arxiv.2001.00002"]);
    expect(second.oa_sources.map((o) => [o.url, o.pdf_url, o.version])).toEqual([["http://arxiv.org/abs/2001.00002", "https://arxiv.org/pdf/2001.00002", "submittedVersion"]]);
    expect(result.data!.notes).toEqual(["years are applied to the publication date OpenAlex records for the work"]);
    expect(result.data!.budget).toMatchObject({ key: false, cost_usd: 0.001 });
    // the key, when one is configured, travels only as a header: never in the address
    expect(h.calls[0]!.url).not.toContain("api_key");
    expect(h.calls[0]!.headers?.["authorization"]).toBeUndefined();
  });

  it("says what it could not apply", async () => {
    const h = harness();
    h.respond(() => json({ meta: { count: 0 }, results: [] }));
    const result = await new OpenAlexProvider(ctxOf(h)).search({ text: "night OR vehicle", match: "boolean", searchIn: "fulltext", oaOnly: false, yearFrom: 2020 }, { page: 1, perPage: 5, sort: "relevance" });
    expect(result.data!.notes.join(" | ")).toContain("full-text search covers only works whose full text OpenAlex holds");
    expect(result.data!.notes.join(" | ")).toContain("boolean mode");
    expect(result.data!.notes.join(" | ")).toContain("years are applied to the publication date");
    expect(h.calls[0]!.url).toContain("search=night+OR+vehicle");
    expect(h.calls[0]!.url).not.toContain("search.title_abstract_keywords");
  });

  it("counts by year in one request and reports what was asked", async () => {
    const h = harness();
    h.respond((url) => {
      expect(url).toContain("group_by=publication_year");
      return json({ meta: { count: 30, x_query: { oql: "count by year" } }, group_by: [{ key: "2021", count: 10 }, { key: "2020", count: 20 }], results: [] });
    });
    const result = await new OpenAlexProvider(ctxOf(h)).countByYear({ text: "tracking", match: "phrase", searchIn: "default", yearFrom: 2019, yearTo: 2021, oaOnly: false });
    expect(result.data).toMatchObject({ total: 30, query_as_run: "count by year" });
    expect([...result.data!.by_year.entries()].sort()).toEqual([
      [2020, 20],
      [2021, 10],
    ]);
  });

  it("says not_found for an unknown DOI and lists by id in the order asked", async () => {
    const h = harness();
    h.respond((url) => (decodeURIComponent(url).includes("/works/doi:10.1000/nope") ? json({ error: "Not Found", message: "Work doi:10.1000/nope not found" }, 404) : json({ meta: { count: 1 }, results: [work("W2", "Second")] })));
    const provider = new OpenAlexProvider(ctxOf(h));
    expect((await provider.getWork({ doi: "10.1000/nope" })).status).toMatchObject({ status: "not_found", http_status: 404 });
    const listed = await provider.listByIds(["W1", "W2"]);
    expect(listed.data!.map((r) => r.openalex_id)).toEqual(["W2"]);
    expect(listed.status.message).toContain("1 of 2");
    expect(h.calls[1]!.url).toContain("filter=openalex:W1|W2&per_page=2");
  });

  it("names an unactivated key (403 key_not_activated) an authentication problem", async () => {
    const h = harness();
    h.respond(() => json({ error: "key_not_activated", message: "This key has not been activated" }, 403));
    expect((await new OpenAlexProvider(ctxOf(h)).getWork({ doi: "10.1000/a" })).status).toMatchObject({ status: "auth_error", http_status: 403 });
  });
});

describe("arXiv provider", () => {
  it("parses a feed and recognises arXiv's error entry", () => {
    const parsed = parseFeed(feed(`${entry("2001.00001", "Referring Multi-Object Tracking", "\n    <arxiv:comment>Code at https://github.com/org/rmot</arxiv:comment>\n    <arxiv:journal_ref>CVPR 2023</arxiv:journal_ref>\n    <arxiv:doi>10.1000/cvpr</arxiv:doi>")}`, 462));
    expect(parsed.total).toBe(462);
    expect(parsed.error).toBeNull();
    expect(parsed.entries[0]).toMatchObject({ id: "2001.00001", version: null, title: "Referring Multi-Object Tracking", comment: "Code at https://github.com/org/rmot", journal_ref: "CVPR 2023", doi: "10.1000/cvpr", authors: ["Ada Lovelace", "Grace Hopper"], categories: ["cs.CV"], pdf_url: "http://arxiv.org/pdf/2001.00001" });
    const error = parseFeed(feed(`  <entry><id>http://arxiv.org/api/errors</id><title>Error</title><summary>Invalid query string: '( ( ('</summary></entry>`, 1));
    expect(error.error).toBe("Invalid query string: '( ( ('");
    expect(error.entries).toHaveLength(0);
    // the shape arXiv really returns: attributes in another order, the version in the id, escaped text
    const real = parseFeed(
      `<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <link href="http://arxiv.org/api/query?search_query%3Dall:tracking" rel="self" type="application/atom+xml"/>
  <title type="html">ArXiv Query</title>
  <id>http://arxiv.org/api/cHxbiXaZq7ZbXhJ7</id>
  <opensearch:totalResults xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/">1</opensearch:totalResults>
  <opensearch:startIndex xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/">0</opensearch:startIndex>
  <entry>
    <id>http://arxiv.org/abs/2101.00001v2</id>
    <updated>2021-06-01T00:00:00Z</updated>
    <published>2021-01-03T18:33:21Z</published>
    <title>TrackFormer: &amp; tracking &lt;with&gt; transformers</title>
    <summary>Abstract line one.
Line two with caf&#233;.</summary>
    <author><name>Ada Lovelace</name></author>
    <arxiv:doi xmlns:arxiv="http://arxiv.org/schemas/atom">10.1000/cvpr</arxiv:doi>
    <link href="http://arxiv.org/abs/2101.00001v2" rel="alternate" type="text/html"/>
    <link title="pdf" href="http://arxiv.org/pdf/2101.00001v2" rel="related" type="application/pdf"/>
    <arxiv:primary_category xmlns:arxiv="http://arxiv.org/schemas/atom" term="cs.CV" scheme="http://arxiv.org/schemas/atom"/>
    <category term="cs.CV" scheme="http://arxiv.org/schemas/atom"/>
    <category term="cs.AI" scheme="http://arxiv.org/schemas/atom"/>
  </entry>
</feed>`,
    );
    expect(real.error).toBeNull();
    expect(real.total).toBe(1);
    expect(real.entries[0]).toMatchObject({ id: "2101.00001", version: 2, title: "TrackFormer: & tracking <with> transformers", summary: "Abstract line one. Line two with café.", doi: "10.1000/cvpr", pdf_url: "http://arxiv.org/pdf/2101.00001v2", categories: ["cs.CV", "cs.AI"] });
    expect(parseFeed("<feed><entry><id>http://arxiv.org/api/errors#incorrect_id_format_for_1234.12345</id><title>Error</title><summary>Incorrect id format for 1234.12345</summary></entry></feed>")).toMatchObject({ error: "Incorrect id format for 1234.12345", entries: [] });
    expect(parseFeed("not a feed")).toEqual({ total: null, entries: [], error: null });
  });

  it("builds the phrase query with the date range and maps records", async () => {
    const h = harness();
    h.respond((url) => {
      const q = decodeURIComponent(url);
      expect(q).toContain('search_query=(abs:"night vehicle detection" OR ti:"night vehicle detection") AND submittedDate:[202001010000 TO 202212312359]');
      expect(q).toContain("sortBy=relevance");
      return atom(feed(entry("2003.00002", "Night Vehicle Detection"), 1));
    });
    const result = await new ArxivProvider(ctxOf(h)).search({ text: "night vehicle detection", match: "phrase", searchIn: "default", yearFrom: 2020, yearTo: 2022, oaOnly: false, types: ["article"] }, { page: 1, perPage: 5, sort: "cited" });
    expect(result.status.status).toBe("ok");
    const record = result.data!.records[0]!;
    expect(record).toMatchObject({ title: "Night Vehicle Detection", arxiv_id: "2003.00002", year: 2021, type: "preprint", doi: null });
    expect(record.dois).toEqual(["10.48550/arxiv.2003.00002"]);
    expect(record.oa).toEqual({ is_oa: true, status: "preprint" });
    expect(record.oa_sources[0]).toMatchObject({ url: "https://arxiv.org/abs/2003.00002", pdf_url: "http://arxiv.org/pdf/2003.00002" });
    const notes = result.data!.notes.join(" ");
    expect(notes).toContain("no citation counts");
    expect(notes).toContain("no document types");
    expect(notes).toContain("submission date");
    expect(result.data!.next_page).toBeNull();
  });

  it("passes boolean queries and field-prefixed queries through, and builds words mode", async () => {
    const h = harness();
    h.respond(() => atom(feed("", 0)));
    const provider = new ArxivProvider(ctxOf(h));
    const spec = { match: "boolean" as const, searchIn: "default" as const, oaOnly: false };
    await provider.search({ ...spec, text: 'ti:tracking AND abs:"multi object"' }, { page: 1, perPage: 5, sort: "relevance" });
    expect(decodeURIComponent(h.calls[0]!.url)).toContain("search_query=ti:tracking AND abs:\"multi object\"");
    await provider.search({ ...spec, match: "words", text: "night vehicle detection" }, { page: 1, perPage: 5, sort: "relevance" });
    expect(decodeURIComponent(h.calls[1]!.url)).toContain("search_query=((abs:night AND abs:vehicle AND abs:detection) OR (ti:night AND ti:vehicle AND ti:detection))");
    expect(decodeURIComponent(h.calls[1]!.url)).toContain("sortBy=relevance");
  });

  it("counts the range and each year of a short range, and only the range of a long one", async () => {
    const h = harness();
    h.respond((url) => {
      const total = /submittedDate:\[(\d{4})/.exec(decodeURIComponent(url))?.[1];
      return atom(feed("", Number(total) - 2000));
    });
    const provider = new ArxivProvider(ctxOf(h));
    const spec = { text: "tracking", match: "phrase" as const, searchIn: "default" as const, oaOnly: false };
    const short = await provider.countByYear({ ...spec, yearFrom: 2020, yearTo: 2022 }, 2020, 2022);
    expect(short.data!.total).toBe(20);
    expect([...short.data!.by_year!.entries()]).toEqual([
      [2020, 20],
      [2021, 21],
      [2022, 22],
    ]);
    expect(short.status).toEqual({ source: "arxiv", status: "ok", cache: "miss" });
    expect(h.calls).toHaveLength(4);
    expect(h.slept.filter((ms) => ms === MIN_INTERVAL_MS.arxiv)).toHaveLength(3);
    h.calls.length = 0;
    const long = await provider.countByYear({ ...spec, yearFrom: 2015, yearTo: 2024 }, 2015, 2024);
    expect(long.data).toMatchObject({ total: 15, by_year: null, years_not_counted: 10 });
    expect(h.calls).toHaveLength(1);
    expect(MAX_YEAR_REQUESTS).toBe(6);
  });

  it("counts from the cache on a repeated question and says so", async () => {
    const h = harness();
    const dir = mkdtempSync(join(tmpdir(), "x-lit-disco-cache-"));
    tempDirs.push(dir);
    let n = 0;
    h.respond(() => atom(feed("", ++n)));
    const provider = new ArxivProvider({ http: new HttpGateway(config(), new ResponseCache(join(dir, "discovery"), () => h.clock), h.env), cfg: config(), now: () => new Date(h.clock) });
    const spec = { text: "tracking", match: "phrase" as const, searchIn: "default" as const, oaOnly: false };
    const first = await provider.countByYear(spec, 2020, 2020);
    expect(first.data!.total).toBe(1);
    expect(first.status.cache).toBe("miss");
    const second = await provider.countByYear(spec, 2020, 2020);
    expect(second.data!.total).toBe(1);
    expect(second.status.cache).toBe("hit");
    expect(h.calls).toHaveLength(1);
    expect(h.slept).toEqual([]);
  });

  it("lists every version with its date (two requests)", async () => {
    const h = harness();
    h.respond((url) => (url.includes("id_list=1602.00763&")
      ? atom(feed(entry("1602.00763v2", "SORT"), 1))
      : atom(feed(`${entry("1602.00763v1", "SORT")}${entry("1602.00763v2", "SORT")}`, 2))));
    const versions = await new ArxivProvider(ctxOf(h)).versions("1602.00763");
    expect(versions.data!.latest).toBe(2);
    expect(versions.data!.versions.map((v) => v.version)).toEqual([1, 2]);
    expect(decodeURIComponent(h.calls[1]!.url)).toContain("id_list=1602.00763v1,1602.00763v2");
  });

  it("reports arXiv's error entry as an invalid query and an unknown id as not found", async () => {
    const h = harness();
    h.respond(() => atom(feed(`  <entry><id>http://arxiv.org/api/errors</id><title>Error</title><summary>Incorrect id format for 1234.12345</summary></entry>`, 1)));
    expect((await new ArxivProvider(ctxOf(h)).byId("1234.12345", null)).status).toMatchObject({ status: "invalid_query" });
    h.respond(() => atom(feed("", 0)));
    expect((await new ArxivProvider(ctxOf(h)).byId("2001.99999", null)).status).toMatchObject({ status: "not_found" });
  });
});

describe("Crossref provider", () => {
  const item = (doi: string, title: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    DOI: doi,
    title: [title],
    author: [{ given: "Ada", family: "Lovelace" }],
    issued: { "date-parts": [[2021, 6]] },
    type: "journal-article",
    "container-title": ["Journal of Tests"],
    "is-referenced-by-count": 5,
    "reference-count": 2,
    URL: `https://doi.org/${doi}`,
    license: [{ URL: "http://creativecommons.org/licenses/by/4.0/", "content-version": "vor", "delay-in-days": 0 }],
    link: [{ URL: "https://publisher.example/a.pdf", "content-type": "application/pdf", "content-version": "vor", "intended-application": "text-mining" }],
    resource: { primary: { URL: "https://publisher.example/a" } },
    volume: "7",
    issue: "3",
    page: "1-9",
    ...extra,
  });

  it("maps a work, keeps declared licences and only calls a licence open when it is one", async () => {
    const h = harness();
    h.respond(() => json({ status: "ok", message: item("10.1000/a", "Tracking by <i>test</i>", { abstract: "<jats:p>Track &amp; report.</jats:p>" }) }));
    const result = await new CrossrefProvider(ctxOf(h)).getWork("10.1000/a", true);
    const record = result.data!.record;
    expect(record).toMatchObject({ title: "Tracking by <i>test</i>", doi: "10.1000/a", year: 2021, date: "2021-06", venue: "Journal of Tests", volume: "7", issue: "3", pages: "1-9", abstract: "Track & report.", cited_by_count: 5, reference_count: 2, publisher: null });
    expect(record.oa).toEqual({ is_oa: true, status: "open_license_declared" });
    expect(record.oa_sources[0]).toMatchObject({ url: "https://publisher.example/a", pdf_url: "https://publisher.example/a.pdf", license: "http://creativecommons.org/licenses/by/4.0/", version: "publishedVersion" });
    h.respond(() => json({ status: "ok", message: item("10.1000/b", "Closed", { license: [{ URL: "http://onlinelibrary.wiley.com/termsAndConditions" }] }) }));
    const closed = await new CrossrefProvider(ctxOf(h)).getWork("10.1000/b", false);
    expect(closed.data!.record.oa).toEqual({ is_oa: null, status: null });
    expect(closed.data!.record.oa_sources).toEqual([]);
  });

  it("keeps reference lines as deposited, with DOI where the publisher gave one", () => {
    const lines = referenceLines({ reference: [{ key: "1", DOI: "10.1000/x", "doi-asserted-by": "publisher" }, { key: "2", unstructured: "Smith, J. (2019). Old work. Journal, 1, 2." }, { key: "3", author: "Doe", year: "2020", "article-title": "A title", "journal-title": "Venue", volume: "9", "first-page": "10" }] });
    expect(lines).toEqual([
      { doi: "10.1000/x", raw: "(deposited with a DOI only; no text)", year: null, key: "1" },
      { doi: null, raw: "Smith, J. (2019). Old work. Journal, 1, 2.", year: null, key: "2" },
      { doi: null, raw: "Doe 2020 A title Venue vol. 9 p. 10", year: 2020, key: "3" },
    ]);
  });

  it("reports a non-Crossref DOI as not found, naming the registration agency", async () => {
    const h = harness();
    h.respond((url) => (url.endsWith("/agency") || url.includes("/agency?") ? json({ message: { agency: { id: "datacite" } } }) : new Response("Resource not found.", { status: 404 })));
    const result = await new CrossrefProvider(ctxOf(h)).getWork("10.48550/arxiv.1602.00763", false);
    expect(result.status).toMatchObject({ status: "not_found" });
    expect(result.status.message).toContain("DataCite");
  });

  it("searches titles with query.title and says what a text query cannot do", async () => {
    const h = harness();
    h.respond(() => json({ message: { "total-results": 1, items: [item("10.1000/c1", "ByteTrack", { type: "proceedings-article" })] } }));
    const result = await new CrossrefProvider(ctxOf(h)).search({ text: "night vehicle", match: "phrase", searchIn: "title", oaOnly: false, yearFrom: 2020 }, { page: 1, perPage: 5, sort: "newest" });
    expect(h.calls[0]!.url).toContain("query.title=night%20vehicle");
    expect(h.calls[0]!.url).toContain("sort=published&order=desc");
    expect(h.calls[0]!.url).toContain("from-pub-date:2020-01-01");
    const notes = result.data!.notes.join(" | ");
    expect(notes).toContain("phrase matching is not available on Crossref");
    expect(notes).toContain("applied to titles (query.title)");
    expect(notes).toContain("years are applied to the deposited publication date");
    expect(notes).not.toContain("full-text search");
    expect(result.data!.records[0]).toMatchObject({ doi: "10.1000/c1", type: "proceedings-article" });
  });

  it("counts short ranges year by year and long ranges with one approximate facet request", async () => {
    const h = harness();
    h.respond((url) => {
      if (url.includes("facet=pub-year")) return json({ message: { "total-results": 300, facets: { "pub-year": { "value-count": 3, values: [{ value: "2020", count: 100 }, { value: "2021", count: 100 }, { value: "2022", count: 100 }] } } } });
      const year = /from-pub-date:(\d{4})/.exec(url)?.[1];
      return json({ message: { "total-results": Number(year) - 2000, items: [] } });
    });
    const provider = new CrossrefProvider({ http: new HttpGateway(config({ mailto: "someone@example.org" }), null, h.env), cfg: config({ mailto: "someone@example.org" }), now: () => new Date(h.clock) });
    const spec = { text: "tracking", match: "phrase" as const, searchIn: "default" as const, oaOnly: false, venue: "1234-5678" };
    const short = await provider.countByYear(spec, 2021, 2022);
    expect(short.data).toMatchObject({ total: 43, approximate: true });
    expect(h.calls[0]!.url).toContain("query.bibliographic=tracking");
    expect(h.calls[0]!.url).toContain("issn:1234-5678");
    expect(h.calls[0]!.url).toContain("mailto=someone%40example.org");
    expect(h.calls[0]!.url).toContain("rows=0");
    // the contact address is sent, but never echoed in a result
    expect(JSON.stringify(short)).not.toContain("someone@example.org");
    expect(short.status.cache).toBe("miss");
    // an exact count: a journal and years, no text query
    const exact = await provider.countByYear({ ...spec, text: undefined }, 2021, 2022);
    expect(exact.data).toMatchObject({ total: 43, approximate: false });
    const long = await provider.countByYear({ ...spec, text: undefined }, 2010, 2030);
    expect(long.data).toMatchObject({ total: 300, approximate: true });
    expect([...long.data!.by_year.entries()]).toEqual([
      [2020, 100],
      [2021, 100],
      [2022, 100],
    ]);
  });
});

// ------------------------------------------------------------------ the operations

describe("discover / count / trace / resolve", () => {
  const setup = () => {
    const h = harness();
    const d = discoveryWith(h);
    const routes: Record<string, (url: string) => Response> = {
      openalex: (url) => json({ meta: { count: 2, cost_usd: 0.001, x_query: { oql: "get works about tracking" } }, results: [work("W1", "TrackFormer: tracking with transformers", { abstract_inverted_index: { Tracking: [0], works: [1] } }), work("W2", "ByteTrack")] }),
      arxiv: () => atom(feed(`${entry("2101.00001", "TrackFormer: tracking with transformers")}${entry("2110.00001", "A survey of tracking")}`, 2)),
      crossref: () => json({ message: { "total-results": 1, items: [{ DOI: "10.1000/c1", title: ["ByteTrack"], issued: { "date-parts": [[2021]] }, type: "proceedings-article" }] } }),
    };
    h.respond((url) => {
      const key = url.includes("api.openalex.org") ? "openalex" : url.includes("export.arxiv.org") ? "arxiv" : "crossref";
      return routes[key]!(url);
    });
    return { h, d, routes };
  };

  it("interleaves the sources by rank, joins only by identifiers and cross-references look-alikes", async () => {
    const { d } = setup();
    const out = await d.discover({ query: "tracking", yearFrom: 2020, yearTo: 2022 });
    expect(out.status).toBe("ok");
    expect((out.sources as Array<Record<string, unknown>>).map((s) => [s.source, s.status, s.total, s.returned, s.cache])).toEqual([
      ["openalex", "ok", 2, 2, "miss"],
      ["arxiv", "ok", 2, 2, "miss"],
      ["crossref", "ok", 1, 1, "miss"],
    ]);
    const results = out.results as Array<Record<string, unknown>>;
    // rank 1 of every source first (OpenAlex, arXiv, Crossref), then rank 2 of every source
    expect(results.map((r) => r.title)).toEqual(["TrackFormer: tracking with transformers", "TrackFormer: tracking with transformers", "ByteTrack", "ByteTrack", "A survey of tracking"]);
    expect(results.map((r) => (r.sources as Array<{ source: string }>)[0]!.source)).toEqual(["openalex", "arxiv", "crossref", "openalex", "arxiv"]);
    // the two TrackFormer records share no identifier: they stay two results that point at each other
    expect(results[0]!.possible_same_work).toHaveLength(1);
    expect(results[1]!.possible_same_work).toHaveLength(1);
    expect(results[0]!.match_basis).toEqual([]);
    // two records called "ByteTrack" with different DOIs: neither joined nor cross-referenced (short title)
    expect(results[2]!.possible_same_work).toBeUndefined();
    expect(results[3]!.possible_same_work).toBeUndefined();
    expect(results[0]!.kind).toBe("published");
    expect(results[1]!.kind).toBe("preprint");
    expect(results[0]!.date_precision).toBe("day");
    expect(results[0]!.abstract).toBe("Tracking works");
    expect(out.next_page).toBeNull();
    expect(out.truncated).toBe(false);
    expect(out.returned).toEqual({ merged: 5, by_source: { openalex: 2, arxiv: 2, crossref: 1 } });
    const notes = out.notes as string[];
    expect(notes).toEqual(expect.arrayContaining([expect.stringContaining("only the query text"), expect.stringContaining('total is "unknown"'), expect.stringContaining("not the full text"), expect.stringContaining("possible_same_work")]));
  });

  it("reports truncation, the next page and unknown totals", async () => {
    const { h, d, routes } = setup();
    routes.openalex = (url) => json({ meta: { count: 40 }, results: [work("W1", "TrackFormer: tracking with transformers"), work("W2", "ByteTrack")] });
    routes.crossref = () => json({ message: { items: [{ DOI: "10.1000/c1", title: ["ByteTrack"] }] } });
    const out = await d.discover({ query: "tracking", limitPerSource: 2 });
    expect(out.truncated).toBe(true);
    expect(out.next_page).toBe(2);
    const sources = out.sources as Array<Record<string, unknown>>;
    expect(sources.find((s) => s.source === "openalex")!.next_page).toBe(2);
    expect(sources.find((s) => s.source === "crossref")!.total).toBe("unknown");
    expect(h.calls.find((c) => c.url.includes("openalex"))!.url).toContain("page=1");
    await d.discover({ query: "tracking", limitPerSource: 2, page: 2 });
    expect(h.calls.filter((c) => c.url.includes("openalex")).at(-1)!.url).toContain("page=2");
  });

  it("is partial when one source fails and failed when all fail; failures are named, never empty lists", async () => {
    const { h, d, routes } = setup();
    routes.arxiv = () => json({ message: "Rate limit exceeded" }, 429, { "retry-after": "900" });
    const partial = await d.discover({ query: "tracking" });
    expect(partial.status).toBe("partial");
    expect((partial.sources as Array<Record<string, unknown>>).find((s) => s.source === "arxiv")).toMatchObject({ status: "rate_limited", retry_after_s: 900 });
    expect((partial.results as unknown[]).length).toBeGreaterThan(0);
    routes.openalex = () => new Response("upstream error", { status: 500 });
    routes.crossref = () => Promise.reject(new TypeError("fetch failed")) as never;
    const failed = await d.discover({ query: "tracking" });
    expect(failed.status).toBe("failed");
    expect((failed.sources as Array<Record<string, unknown>>).map((s) => s.status)).toEqual(["http_error", "rate_limited", "network_error"]);
    expect(failed.results).toEqual([]);
    expect(h.calls.length).toBeGreaterThan(0);
  });

  it("returns no_results and tells disabled sources apart", async () => {
    const h = harness();
    const d = discoveryWith(h);
    h.respond((url) => {
      if (url.includes("api.openalex.org")) return json({ meta: { count: 0 }, results: [] });
      if (url.includes("export.arxiv.org")) return atom(feed("", 0));
      return json({ message: { "total-results": 0, items: [] } });
    });
    const out = await d.discover({ query: "nothing matches this" });
    expect(out.status).toBe("no_results");
    expect(out.results).toEqual([]);
    expect(out.returned).toEqual({ merged: 0, by_source: { openalex: 0, arxiv: 0, crossref: 0 } });
    h.calls.length = 0;
    const only = discoveryWith(h, config({ network: ["openalex"] }));
    const disabled = await only.discover({ query: "tracking", sources: ["openalex", "arxiv"] });
    expect(disabled.status).toBe("no_results");
    expect((disabled.sources as Array<Record<string, unknown>>).map((s) => [s.source, s.status])).toEqual([
      ["openalex", "no_results"],
      ["arxiv", "disabled"],
    ]);
    expect((disabled.sources as Array<Record<string, unknown>>)[1]!.message).toContain("X_LIT_DISCOVERY");
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]!.url).toContain("api.openalex.org");
    // a source that was not asked is not called, and not reported
    h.calls.length = 0;
    const one = await d.discover({ query: "tracking", sources: ["crossref"] });
    expect((one.sources as unknown[]).map((s) => (s as Record<string, unknown>).source)).toEqual(["crossref"]);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]!.url).toContain("api.crossref.org");
  });

  it("when a phrase finds nothing at a source, says what phrase asked for and names the wider mode — not for a failed source, not when words were asked", async () => {
    const { h, d, routes } = setup();
    // seen live on 2026-11-28: a five-word topic typed as a query, phrase by default — two sources had nothing, the third answered fuzzy
    routes.arxiv = () => atom(feed("", 0));
    routes.openalex = () => json({ meta: { count: 0 }, results: [] });
    const mixed = await d.discover({ query: "occlusion-robust tracking survey" });
    expect(mixed.status).toBe("ok");
    expect(mixed.query).toMatchObject({ match: "phrase" });
    expect((mixed.sources as Array<Record<string, unknown>>).map((s) => [s.source, s.status])).toEqual([
      ["openalex", "no_results"],
      ["arxiv", "no_results"],
      ["crossref", "ok"],
    ]);
    expect(mixed.notes).toEqual(expect.arrayContaining([expect.stringContaining('match "phrase" asked for these words next to each other'), expect.stringContaining('"match": "words"')]));
    // nothing at all: still said, with the status that says so
    const none = await d.discover({ query: "occlusion-robust tracking survey", sources: ["openalex"] });
    expect(none.status).toBe("no_results");
    expect((none.notes as string[]).at(-1)).toContain('"match": "words"');
    // a failed source is not a missing phrase: no such note
    routes.arxiv = () => json({ message: "Rate limit exceeded" }, 429, { "retry-after": "900" });
    routes.openalex = () => json({ meta: { count: 1 }, results: [work("W1", "TrackFormer: tracking with transformers")] });
    const failed = await d.discover({ query: "occlusion-robust tracking survey" });
    expect(failed.status).toBe("partial");
    expect((failed.notes as string[]).some((n) => n.includes('match "phrase"'))).toBe(false);
    // the caller already asked for the words: nothing to suggest
    routes.arxiv = () => atom(feed("", 0));
    const words = await d.discover({ query: "occlusion-robust tracking survey", match: "words", sources: ["arxiv"] });
    expect(words.status).toBe("no_results");
    expect(words.notes).toEqual(expect.not.arrayContaining([expect.stringContaining('match "phrase"')]));
    expect(h.calls.at(-1)!.url).toContain("AND");

    // a count of 0 for a phrase says what the 0 means; a count above 0 adds nothing
    const countRoutes = (openAlexCount: number) => (url: string): Response => {
      if (url.includes("api.openalex.org")) return json({ meta: { count: openAlexCount }, group_by: [] });
      if (url.includes("export.arxiv.org")) return atom(feed("", 4));
      return json({ message: { "total-results": 5000 } });
    };
    h.respond(countRoutes(0));
    const zero = await d.count({ query: "occlusion-robust tracking survey", yearFrom: 2024, yearTo: 2025 });
    expect(zero.status).toBe("ok");
    expect((zero.sources as Array<Record<string, unknown>>).find((s) => s.source === "openalex")).toMatchObject({ total_in_range: 0 });
    expect(zero.limitations).toEqual([...COUNT_LIMITATIONS, expect.stringContaining('match "phrase" counted only records with these words next to each other')]);
    h.respond(countRoutes(30));
    const some = await d.count({ query: "tracking", yearFrom: 2024, yearTo: 2025 });
    expect(some.limitations).toEqual(COUNT_LIMITATIONS);
  });

  it("refuses missing queries and impossible years without a request", async () => {
    const { h, d } = setup();
    expect(await d.discover({})).toMatchObject({ status: "failed", error: "invalid_arguments" });
    expect(await d.count({ query: "x", yearFrom: 2024, yearTo: 2020 })).toMatchObject({ error: "invalid_arguments" });
    expect(await d.count({ query: "x", yearFrom: 1900, yearTo: 2020 })).toMatchObject({ error: "invalid_arguments" });
    expect(await d.trace({ id: "not an id", direction: "citing" })).toMatchObject({ error: "invalid_arguments" });
    expect(await d.resolve({})).toMatchObject({ error: "invalid_arguments" });
    expect(h.calls).toHaveLength(0);
  });

  it("drops abstracts on request and reports the query as run", async () => {
    const { d } = setup();
    const out = await d.discover({ query: "tracking", withAbstract: false, sources: ["openalex"] });
    expect(out.results).toEqual([expect.objectContaining({ title: "TrackFormer: tracking with transformers" }), expect.objectContaining({ title: "ByteTrack" })]);
    expect((out.results as Array<Record<string, unknown>>).every((r) => !("abstract" in r))).toBe(true);
    expect(out.query).toMatchObject({ text: "tracking", match: "phrase", search_in: "default" });
  });

  it("counts per source without summing and carries the limitations", async () => {
    const { h, d } = setup();
    h.respond((url) => {
      if (url.includes("api.openalex.org")) return json({ meta: { count: 30, x_query: { oql: "get the count of works about tracking by year" } }, group_by: [{ key: "2022", count: 30 }] });
      if (url.includes("export.arxiv.org")) return atom(feed("", 4));
      return json({ message: { "total-results": 5000 } });
    });
    const out = await d.count({ query: "tracking", yearFrom: 2021, yearTo: 2022 });
    expect(out.status).toBe("ok");
    expect(out.query).toMatchObject({ year_from: 2021, year_to: 2022 });
    const sources = out.sources as Array<Record<string, unknown>>;
    const oa = sources.find((s) => s.source === "openalex")!;
    expect(oa).toMatchObject({ total_in_range: 30, approximate: false, by_year_sum: 30 });
    expect(oa.by_year).toEqual([{ year: 2021, count: 0 }, { year: 2022, count: 30 }]);
    expect(oa.without_year).toBe(0);
    expect(sources.find((s) => s.source === "crossref")).toMatchObject({ approximate: true, total_in_range: 10_000 });
    expect(sources.find((s) => s.source === "arxiv")).toMatchObject({ total_in_range: 4 });
    expect(out.limitations as string[]).toContain(COUNT_LIMITATIONS[0]!);
    expect(out.dedupe).toMatchObject({ rule: expect.stringContaining("NOT summed") });
    expect(out.sources_asked).toEqual(["openalex", "crossref", "arxiv"]);
    // nothing in the answer sums the sources up
    expect(JSON.stringify(out)).not.toMatch(/\b10034\b/u);
  });

  it("counts a long range without per-year requests where they would cost too much, and says so", async () => {
    const { h, d } = setup();
    h.respond((url) => {
      if (url.includes("api.openalex.org")) return json({ meta: { count: 300 }, group_by: [] });
      if (url.includes("export.arxiv.org")) return atom(feed("", 20));
      return json({ message: { "total-results": 500, facets: { "pub-year": { values: [{ value: "2021", count: 200 }, { value: "2022", count: 300 }] } } } });
    });
    const out = await d.count({ query: "tracking", yearFrom: 2010, yearTo: 2029 });
    expect(out.status).toBe("ok");
    const sources = out.sources as Array<Record<string, unknown>>;
    expect(sources.find((s) => s.source === "arxiv")).toMatchObject({ total_in_range: 20, by_year: null, partial: true, years_not_counted: 20 });
    expect(sources.find((s) => s.source === "crossref")).toMatchObject({ total_in_range: 500, approximate: true });
    expect(sources.find((s) => s.source === "arxiv")!.method).toEqual(expect.stringContaining("one request for the whole range"));
    expect(out.query).toMatchObject({ year_from: 2010, year_to: 2029 });
  });

  it("walks the reference list in printed order and the citing works, and names what was not linked", async () => {
    const { h, d } = setup();
    const sortWork = (): Response => json({ ...work("W9", "SORT"), referenced_works: ["https://openalex.org/W1", "https://openalex.org/W2", "https://openalex.org/W3"], referenced_works_count: 3, cited_by_count: 5000 });
    h.respond((url) => {
      const decoded = decodeURIComponent(url);
      if (decoded.includes("/works/doi:10.1000/sort") || decoded.includes("/works/W9?")) return sortWork();
      if (url.includes("/references")) return json({ references: [{ raw_reference_string: null, raw_doi: "https://doi.org/10.1000/w1", work_id: "https://openalex.org/W1" }, { raw_reference_string: "Unmatched line.", raw_doi: null, work_id: null }] });
      if (url.includes("filter=cites:")) return json({ meta: { count: 40, x_query: { oql: "get works citing" } }, results: [work("W7", "Deep SORT", { cited_by_count: 6000 }), work("W8", "ByteTrack")] });
      if (url.includes("api.crossref.org")) {
        return json({ status: "ok", message: { DOI: "10.1000/sort", title: ["SORT"], issued: { "date-parts": [[2016, 2, 24]] }, type: "journal-article", "container-title": ["Transactions on Tests"], "is-referenced-by-count": 3878, URL: "https://doi.org/10.1000/sort", reference: [{ key: "ref1", DOI: "10.1000/w1", unstructured: null }, { key: "ref2", unstructured: "Smith J. An old paper. Journal 1990." }, { key: "ref3", author: "Doe", year: "2020", "article-title": "A title", "journal-title": "Venue", volume: "9", "first-page": "10" }] } });
      }
      return json({ meta: { count: 2 }, results: [work("W2", "Second"), work("W1", "First")] });
    });
    const refs = await d.trace({ id: "10.1000/sort", direction: "references", includeUnmatched: true });
    expect(refs.status).toBe("ok");
    expect(refs.id).toMatchObject({ kind: "doi", doi: "10.1000/sort", openalex_id: "W9" });
    expect((refs.paper as Record<string, unknown>).cited_by_count).toBe(5000);
    const [oa, cr] = refs.sources as Array<Record<string, unknown>>;
    expect(oa).toMatchObject({ source: "openalex", total: 3, returned: 2, next_page: null });
    // the order of the reference list is kept even though the API returns another order
    expect((oa!.items as Array<Record<string, unknown>>).map((i) => i.title)).toEqual(["First", "Second"]);
    expect(oa!.printed_reference_list).toMatchObject({ lines: 2, linked: 1, unlinked: 1, unlinked_sample: ["Unmatched line."] });
    expect(cr).toMatchObject({ source: "crossref", total: 3, returned: 3, unlinked: 2 });
    expect((cr!.items as Array<Record<string, unknown>>).map((i) => [i.matched, i.doi])).toEqual([
      [true, "10.1000/w1"],
      [false, null],
      [false, null],
    ]);
    // the second page of a list is a slice
    const page2 = await d.trace({ id: "10.1000/sort", direction: "references", perPage: 2, page: 2, sources: ["crossref"] });
    expect((page2.sources as Array<Record<string, unknown>>)[0]).toMatchObject({ page: 2, next_page: null, returned: 1 });
    const citing = await d.trace({ id: "W9", direction: "citing", sources: ["openalex"] });
    expect(citing.status).toBe("ok");
    expect((citing.sources as Array<Record<string, unknown>>)[0]).toMatchObject({ total: 40, returned: 2, next_page: 2, page: 1, query_as_run: "get works citing" });
    expect(citing.paper).toMatchObject({ title: "SORT", openalex_id: "W9" });
    // OpenAlex lists citing works; Crossref cannot, and says so instead of returning nothing
    const both = await d.trace({ id: "10.1000/sort", direction: "citing" });
    expect((both.sources as Array<Record<string, unknown>>).map((s) => [s.source, s.status])).toEqual([
      ["openalex", "ok"],
      ["crossref", "not_covered"],
    ]);
  });

  it("says not_found for an unknown identifier", async () => {
    const { h, d } = setup();
    h.respond(() => new Response("Resource not found.", { status: 404 }));
    expect((await d.trace({ id: "10.9999/unknown", direction: "citing" })).status).toBe("not_found");
    expect((await d.resolve({ id: "10.9999/unknown" })).status).toBe("not_found");
    expect((await d.resolve({ id: "arXiv:2001.99999" })).status).toBe("not_found");
  });

  it("resolves an arXiv paper to every version and its published DOI", async () => {
    const { h, d } = setup();
    h.respond((url) => {
      if (url.includes("export.arxiv.org")) {
        return atom(feed(decodeURIComponent(url).includes("v1,") ? `${entry("1602.00763v1", "SORT")}${entry("1602.00763v2", "SORT")}` : entry("1602.00763v2", "SORT", "\n    <arxiv:doi>10.1109/icip.2016.7533003</arxiv:doi>"), 2));
      }
      if (url.includes("api.openalex.org")) return json(work("W2252355370", "Simple online and realtime tracking", { doi: "https://doi.org/10.1109/icip.2016.7533003", cited_by_count: 4000, publication_year: 2016, publication_date: "2016-09-25", ids: { openalex: "https://openalex.org/W2252355370", arxiv: "https://arxiv.org/abs/1602.00763" }, locations: [{ is_oa: false, landing_page_url: "https://doi.org/10.1109/icip.2016.7533003", pdf_url: null, license: null, version: "publishedVersion", doi: "https://doi.org/10.1109/icip.2016.7533003" }, { is_oa: true, landing_page_url: "http://arxiv.org/abs/1602.00763", pdf_url: "https://arxiv.org/pdf/1602.00763", license: null, version: "submittedVersion", doi: "https://doi.org/10.48550/arxiv.1602.00763" }] }));
      return json({ status: "ok", message: { DOI: "10.1109/icip.2016.7533003", title: ["Simple online and realtime tracking"], issued: { "date-parts": [[2016, 9]] }, type: "proceedings-article", "container-title": ["ICIP 2016"], "is-referenced-by-count": 3878, URL: "https://doi.org/10.1109/icip.2016.7533003" } });
    });
    const out = await d.resolve({ id: "arXiv:1602.00763" });
    expect(out.status).toBe("ok");
    const matches = out.matches as Array<Record<string, unknown>>;
    expect(matches).toHaveLength(1);
    const match = matches[0]!;
    expect(match.match).toEqual({ basis: "arxiv", exact: true });
    const ids = match.identifiers as Record<string, unknown>;
    expect([...(ids.dois as string[])].sort()).toEqual(["10.1109/icip.2016.7533003", "10.48550/arxiv.1602.00763"]);
    expect(ids).toMatchObject({ arxiv_id: "1602.00763", arxiv_version: 2, openalex_id: "W2252355370", published_dois: ["10.1109/icip.2016.7533003"], preprint_dois: ["10.48550/arxiv.1602.00763"] });
    expect(match.published_version).toEqual({ doi: "10.1109/icip.2016.7533003", url: "https://doi.org/10.1109/icip.2016.7533003" });
    expect((match.arxiv_versions as Array<Record<string, unknown>>).map((v) => [v.version, v.url])).toEqual([
      [1, "https://arxiv.org/abs/1602.00763v1"],
      [2, "https://arxiv.org/abs/1602.00763v2"],
    ]);
    // the leading record is OpenAlex's (the published article), so its facts are shown
    expect(match.record).toMatchObject({ title: "Simple online and realtime tracking", cited_by_count: 4000, kind: "published", year: 2016, date_precision: "day", venue: "Journal of Tests", arxiv_id: "1602.00763" });
    expect([...((match.record as Record<string, unknown>).match_basis as string[])].sort()).toEqual(["arxiv_id", "doi"]);
    expect((match.record as Record<string, unknown>).sources).toEqual([
      { source: "openalex", id: "W2252355370", url: "https://openalex.org/W2252355370", raw_type: "article" },
      { source: "crossref", id: "10.1109/icip.2016.7533003", url: "https://doi.org/10.1109/icip.2016.7533003", raw_type: "proceedings-article" },
      { source: "arxiv", id: "1602.00763v2", url: "https://arxiv.org/abs/1602.00763v2", raw_type: "preprint" },
    ]);
    // the copies the members declare, the leading record's first; a licence nobody stated is "unknown"
    const copies = (match.record as Record<string, unknown>).oa_sources as Array<Record<string, unknown>>;
    expect(copies).toHaveLength(2);
    expect(copies[0]).toEqual({ host: "arxiv.org", url: "http://arxiv.org/abs/1602.00763", pdf_url: "https://arxiv.org/pdf/1602.00763", license: "unknown", version: "submittedVersion", declared_by: "openalex", direct_pdf: true });
    expect(copies[1]).toMatchObject({ pdf_url: "http://arxiv.org/pdf/1602.00763v2", declared_by: "arxiv" });
    expect((out.sources as Array<Record<string, unknown>>).map((s) => s.status)).toEqual(["ok", "ok", "ok"]);
    // the submission, then its versions (two requests): three arXiv requests in all
    expect(h.calls.filter((c) => c.url.includes("export.arxiv.org")).length).toBe(3);
  });

  it("a title lookup is a lookup: two different papers of two sources stay two records", async () => {
    const { d } = setup();
    const out = await d.resolve({ title: "TrackFormer: tracking with transformers", sources: ["openalex", "arxiv"] });
    expect(out.status).toBe("ok");
    const matches = out.matches as Array<Record<string, unknown>>;
    // every work with that title is listed, the exact title matches first; nothing is merged by title
    expect(matches).toHaveLength(4);
    expect(matches.map((m) => (m.match as Record<string, unknown>).title_exact)).toEqual([true, true, undefined, undefined]);
    // an equal title is not an identity: no match of a title lookup is ever "exact"
    expect(matches.map((m) => (m.match as Record<string, unknown>).exact)).toEqual([false, false, false, false]);
    expect((matches[0]!.match as Record<string, unknown>).basis).toBe("title");
    expect((matches[0]!.record as Record<string, unknown>).possible_same_work).toHaveLength(1);
    expect((matches[2]!.record as Record<string, unknown>).possible_same_work).toBeUndefined();
    expect((out.notes as string[]).join(" ")).toContain("title lookup");
    expect(out.id).toMatchObject({ kind: "unknown", doi: null, arxiv_id: null, openalex_id: null });
    expect(out.title).toBe("TrackFormer: tracking with transformers");
  });
});

// ------------------------------------------------------------------ configuration

describe("configuration", () => {
  // folders of a user "u" that does not exist on the machine running the tests, built with path.resolve from the
  // root of the current drive: the same literals mean the same on Windows and on Linux (continuous integration)
  const U = (...parts: string[]) => resolve(parsePath(process.cwd()).root, "Users", "u", ...parts);
  const parse = (env: Record<string, string>) => parseDiscoveryConfig(env, { libraryCacheDir: U("cache"), pdfRoot: U("pdfs") });

  it("is off by default and never turns itself on", () => {
    const { config: cfg, warnings } = parse({});
    expect(cfg.network).toEqual([]);
    expect(cfg.downloadDir).toBeNull();
    expect(cfg.cacheDir).toBe(join(U("cache"), "discovery"));
    expect(cfg.baseUrls.openalex).toBe("https://api.openalex.org");
    expect(warnings).toEqual([]);
    for (const off of ["0", "off", "no", "false", ""]) expect(parse({ X_LIT_DISCOVERY: off }).config.network).toEqual([]);
  });

  it("accepts all providers, a list, and ignores an unknown name with a warning", () => {
    expect(parse({ X_LIT_DISCOVERY: "1" }).config.network).toEqual(["openalex", "crossref", "arxiv"]);
    expect(parse({ X_LIT_DISCOVERY: "arxiv, openalex" }).config.network).toEqual(["arxiv", "openalex"]);
    const { config: cfg, warnings } = parse({ X_LIT_DISCOVERY: "openalex, semantic_scholar" });
    expect(cfg.network).toEqual(["openalex"]);
    expect(warnings[0]).toContain('unknown provider "semantic_scholar"');
    expect(parse({ X_LIT_DISCOVERY: "bogus" }).config.network).toEqual([]);
  });

  it("validates the contact address, the timeout and the cache switch", () => {
    const ok = parse({ X_LIT_DISCOVERY_MAILTO: "a@b.org", X_LIT_DISCOVERY_TIMEOUT_S: "40", X_LIT_DISCOVERY_CACHE: "0", X_LIT_OPENALEX_KEY: "k" }).config;
    expect(ok).toMatchObject({ mailto: "a@b.org", timeoutMs: 40_000, cacheDir: null, openalexKey: "k" });
    const bad = parse({ X_LIT_DISCOVERY_MAILTO: "not-an-email", X_LIT_DISCOVERY_TIMEOUT_S: "0" });
    expect(bad.config).toMatchObject({ mailto: null, timeoutMs: 20_000 });
    expect(bad.warnings).toHaveLength(2);
  });

  it("turns the download tool on only with an absolute folder, a provider, and not for the PDF folder itself or the cache folder", () => {
    expect(parse({ X_LIT_DISCOVERY: "arxiv", X_LIT_OA_DOWNLOAD_DIR: U("downloads") }).config.downloadDir).toBe(U("downloads"));
    expect(parse({ X_LIT_OA_DOWNLOAD_DIR: U("downloads") }).config.downloadDir).toBeNull();
    expect(parse({ X_LIT_DISCOVERY: "arxiv", X_LIT_OA_DOWNLOAD_DIR: "downloads" }).config.downloadDir).toBeNull();
    expect(parse({ X_LIT_DISCOVERY: "arxiv", X_LIT_OA_DOWNLOAD_DIR: U("pdfs") }).config.downloadDir).toBeNull();
    // not around the response cache, not inside it
    expect(parse({ X_LIT_DISCOVERY: "arxiv", X_LIT_OA_DOWNLOAD_DIR: U("cache") }).config.downloadDir).toBeNull();
    expect(parse({ X_LIT_DISCOVERY: "arxiv", X_LIT_OA_DOWNLOAD_DIR: U("cache", "discovery") }).config.downloadDir).toBeNull();
    expect(parse({ X_LIT_DISCOVERY: "arxiv", X_LIT_OA_DOWNLOAD_DIR: U("cache", "discovery", "oa") }).config.downloadDir).toBeNull();
    expect(parse({ X_LIT_DISCOVERY: "arxiv", X_LIT_OA_DOWNLOAD_DIR: U("cache", "oa") }).config.downloadDir).toBe(U("cache", "oa"));
    // a subfolder of the library, or any other folder, is accepted
    expect(parse({ X_LIT_DISCOVERY: "arxiv", X_LIT_OA_DOWNLOAD_DIR: U("pdfs", "_oa") }).config.downloadDir).toBe(U("pdfs", "_oa"));
  });

  it("compares folders as the file system names them, so that another spelling of a folder is not a way around the rules", () => {
    const work = mkdtempSync(join(tmpdir(), "x-lit-spelling-"));
    try {
      mkdirSync(join(work, "real", "pdfs"), { recursive: true });
      // a path that does not exist yet: the part that exists is resolved, the rest is kept
      expect(canonicalPath(join(work, "real", "not-yet", "deeper"))).toBe(join(realpathSync(work), "real", "not-yet", "deeper"));
      expect(canonicalPath(join(work, "nowhere-at-all", "x"))).toBe(join(realpathSync(work), "nowhere-at-all", "x"));
      let alias = "";
      try {
        // the same folder under another name: a junction on Windows, a symbolic link elsewhere (a short 8.3 name,
        // which the Windows continuous-integration runner has for its temporary folder, is the same case)
        symlinkSync(join(work, "real"), join(work, "alias"), process.platform === "win32" ? "junction" : "dir");
        alias = join(work, "alias");
      } catch {
        alias = ""; // this machine does not allow the link: only the first two checks run
      }
      expect(canonicalPath(work)).toBe(realpathSync(work));
      if (alias === "") return;
      expect(canonicalPath(join(alias, "pdfs"))).toBe(join(realpathSync(work), "real", "pdfs"));

      const withDownload = (download: string) => parseDiscoveryConfig({ X_LIT_DISCOVERY: "arxiv", X_LIT_OA_DOWNLOAD_DIR: download }, { libraryCacheDir: join(work, "real", "cache"), pdfRoot: join(alias, "pdfs") });
      // the PDF folder itself, the folder around the cache and a folder inside the cache are refused through the alias as well
      expect(withDownload(join(alias, "pdfs"))).toMatchObject({ config: { downloadDir: null }, warnings: [expect.stringContaining("must not be the PDF folder itself")] });
      expect(withDownload(join(work, "real", "pdfs"))).toMatchObject({ config: { downloadDir: null }, warnings: [expect.stringContaining("must not be the PDF folder itself")] });
      expect(withDownload(join(alias, "cache"))).toMatchObject({ config: { downloadDir: null }, warnings: [expect.stringContaining("must not contain the cache folder")] });
      expect(withDownload(join(alias, "cache", "discovery", "oa"))).toMatchObject({ config: { downloadDir: null }, warnings: [expect.stringContaining("must not be inside the cache folder")] });
      // a subfolder of the library is accepted, spelled either way
      expect(withDownload(join(alias, "pdfs", "_oa")).config.downloadDir).toBe(join(alias, "pdfs", "_oa"));
      expect(withDownload(join(work, "real", "pdfs", "_oa")).config.downloadDir).toBe(join(work, "real", "pdfs", "_oa"));
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("lets only loopback addresses replace the official endpoints", () => {
    const ok = parse({ X_LIT_DISCOVERY_BASE_URLS: JSON.stringify({ openalex: "http://127.0.0.1:5555", arxiv: "http://localhost:9/api/query" }) });
    expect(ok.config.baseUrls.openalex).toBe("http://127.0.0.1:5555");
    expect(ok.config.baseUrls.arxiv).toBe("http://localhost:9/api/query");
    expect(ok.config.baseUrls.crossref).toBe("https://api.crossref.org");
    const evil = parse({ X_LIT_DISCOVERY_BASE_URLS: JSON.stringify({ openalex: "https://evil.example", crossref: "http://127.0.0.1:1/?x=1", arxiv: "ftp://127.0.0.1" }) });
    expect(evil.config.baseUrls).toEqual({ openalex: "https://api.openalex.org", crossref: "https://api.crossref.org", arxiv: "https://export.arxiv.org/api/query" });
    expect(evil.warnings).toHaveLength(3);
    expect(parse({ X_LIT_DISCOVERY_BASE_URLS: "{not json" }).warnings).toHaveLength(1);
  });

  it("exposes only enabled sources", () => {
    expect(discoveryWith(harness()).sources).toEqual(["openalex", "crossref", "arxiv"]);
    expect(discoveryWith(harness(), config({ network: ["openalex"] })).sources).toEqual(["openalex"]);
  });
});
