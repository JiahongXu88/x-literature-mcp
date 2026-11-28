/**
 * The request rules of the live services, as observed on 2026-11-28.
 *
 * The hand-written fakes of discovery.test.ts answer whatever is asked for, and that is how four
 * requests the real APIs refuse passed every mock test: a Crossref `select` field the list route does
 * not offer, a `select` on a route that takes none, a bare sort value sent to OpenAlex, and a field
 * (the works a paper cites) that OpenAlex returns only when it is named in `select`. The first real
 * run of the tools answered `invalid_query` for two providers and "not found" for a paper that exists.
 *
 * The fake here behaves as the services behaved: it refuses what they refused, with the error bodies
 * they answered, and returns only the fields that were selected. It is still a fake (invented
 * records, no network) — it guards the request contract, not the content of the services.
 */

import { describe, expect, it } from "vitest";

import { createDiscovery, type DiscoveryDeps } from "../src/discovery/aggregate.js";
import { parseDiscoveryConfig } from "../src/discovery/config.js";
import type { HttpEnv } from "../src/discovery/http.js";

type Json = Record<string, unknown>;

/** What the Crossref list route (/works) accepted in `select` on 2026-11-28: its own list, printed in an HTTP 400 to an unknown name. */
const CROSSREF_LIST_SELECTS = new Set(
  "abstract, URL, resource, member, posted, score, created, degree, update-policy, short-title, license, ISSN, container-title, issued, update-to, issue, prefix, approved, indexed, article-number, clinical-trial-number, accepted, author, group-title, DOI, is-referenced-by-count, updated-by, event, chair, standards-body, original-title, funder, translator, published, archive, published-print, alternative-id, subject, subtitle, published-online, publisher-location, content-domain, reference, title, link, type, publisher, volume, references-count, ISBN, issn-type, assertion, deposited, page, contributor, content-created, short-container-title, relation, editor"
    .split(",")
    .map((name) => name.trim()),
);

/** Both services return only the fields a `select` names (and everything when there is none). */
function selectOnly<T>(value: T, select: string | null): T {
  if (select === null || value === null || typeof value !== "object" || Array.isArray(value)) return value;
  const wanted = new Set(select.split(","));
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([key]) => wanted.has(key))) as T;
}

// ------------------------------------------------------------------ invented records in the services' own shapes

const DOI = "10.1109/icip.2016.7533003";

const openalexWork = (id: string, extra: Json): Json => ({
  id: `https://openalex.org/${id}`,
  doi: null,
  title: null,
  publication_year: null,
  publication_date: null,
  type: null,
  authorships: [],
  primary_location: null,
  best_oa_location: null,
  open_access: { is_oa: false, oa_status: "closed" },
  locations: [],
  abstract_inverted_index: null,
  keywords: [],
  cited_by_count: 0,
  referenced_works_count: 0,
  referenced_works: [],
  is_retracted: false,
  language: "en",
  ids: { openalex: `https://openalex.org/${id}` },
  biblio: { volume: null, issue: null, first_page: null, last_page: null },
  ...extra,
});

const OA_COPY = { is_oa: true, landing_page_url: "https://arxiv.org/abs/1602.00763", pdf_url: "https://arxiv.org/pdf/1602.00763", license: null, version: "submittedVersion" };

const OPENALEX: Json[] = [
  openalexWork("W2252355370", {
    doi: `https://doi.org/${DOI}`,
    title: "Simple online and realtime tracking",
    publication_year: 2016,
    publication_date: "2016-08-17",
    type: "conference-paper",
    authorships: [
      { author_position: "first", raw_author_name: "Alex Bewley", author: { id: "https://openalex.org/A5043765267", display_name: "Alex Bewley", given: "Alex", family: "Bewley" }, institutions: [] },
      { author_position: "middle", raw_author_name: "Zongyuan Ge", author: { id: "https://openalex.org/A5…", display_name: "Zongyuan Ge", given: "Zongyuan", family: "Ge" }, institutions: [] },
    ],
    primary_location: { landing_page_url: `https://doi.org/${DOI}`, is_oa: false, version: "publishedVersion", source: { id: "https://openalex.org/S4306420303", display_name: "2016 IEEE International Conference on Image Processing (ICIP)", host_organization_name: "IEEE", issn_l: "1522-4880" } },
    best_oa_location: OA_COPY,
    open_access: { is_oa: true, oa_status: "green", oa_url: "https://arxiv.org/pdf/1602.00763" },
    locations: [{ ...OA_COPY, doi: "https://doi.org/10.48550/arxiv.1602.00763" }, { landing_page_url: `https://doi.org/${DOI}`, pdf_url: null, license: null, version: "publishedVersion", is_oa: false }],
    abstract_inverted_index: { Realtime: [0], estimation: [1], "of": [2], "multiple": [3], objects: [4] },
    keywords: [{ display_name: "Multiple object tracking", id: "https://openalex.org/keywords/…" }],
    cited_by_count: 5480,
    referenced_works: ["https://openalex.org/W2114695542", "https://openalex.org/W2104549277"],
    referenced_works_count: 2,
    ids: { openalex: "https://openalex.org/W2252355370", doi: `https://doi.org/${DOI}`, arxiv: "1602.00763", mag: "2280547267" },
    biblio: { volume: null, issue: null, first_page: "3464", last_page: "3468" },
  }),
  openalexWork("W2603203130", {
    doi: "https://doi.org/10.1109/icip.2017.8296962",
    title: "Simple online and realtime tracking with a deep association metric",
    publication_year: 2017,
    publication_date: "2017-09-01",
    type: "conference-paper",
    authorships: [{ author_position: "first", raw_author_name: "Nicolai Wojke", author: { display_name: "Nicolai Wojke", given: "Nicolai", family: "Wojke" }, institutions: [] }],
    primary_location: { landing_page_url: "https://doi.org/10.1109/icip.2017.8296962", is_oa: false, version: "publishedVersion", source: { display_name: "2017 IEEE International Conference on Image Processing (ICIP)", host_organization_name: "IEEE" } },
    cited_by_count: 6471,
    // this work cites the paper above
    referenced_works: ["https://openalex.org/W2252355370"],
    referenced_works_count: 1,
  }),
  openalexWork("W2114695542", { doi: "https://doi.org/10.1109/cvpr.2006.195", title: "Rapid object detection using a boosted cascade of simple features", publication_year: 2004, publication_date: "2004-06-27", type: "conference-paper", cited_by_count: 16000 }),
  openalexWork("W2104549277", { doi: "https://doi.org/10.1109/cvpr.2016.91", title: "Learning to track at 100 fps with deep regression networks", publication_year: 2016, publication_date: "2016-06-01", type: "conference-paper", cited_by_count: 1800 }),
];

const crossrefWork = (doi: string, extra: Json): Json => ({
  DOI: doi,
  source: "Crossref",
  title: [],
  subtitle: [],
  "short-container-title": [],
  author: [],
  issued: { "date-parts": [[2026]] },
  published: { "date-parts": [[2026]] },
  type: "proceedings-article",
  "container-title": [],
  "is-referenced-by-count": 0,
  "reference-count": 0,
  "references-count": 0,
  reference: [],
  URL: `https://doi.org/${doi}`,
  link: [],
  relation: {},
  publisher: null,
  page: null,
  ...extra,
});

const CROSSREF: Record<string, Json> = {
  [DOI]: crossrefWork(DOI, {
    "reference-count": 2,
    "references-count": 2,
    publisher: "IEEE",
    "published-print": { "date-parts": [[2016, 9]] },
    issued: { "date-parts": [[2016, 9]] },
    published: { "date-parts": [[2016, 9]] },
    DOI,
    type: "proceedings-article",
    page: "3464-3468",
    "is-referenced-by-count": 3881,
    title: ["Simple online and realtime tracking"],
    author: [{ given: "Alex", family: "Bewley" }, { given: "Zongyuan", family: "Ge" }, { given: "Lionel", family: "Ott" }, { given: "Fabio", family: "Ramos" }, { given: "Ben", family: "Upcroft" }],
    member: "263",
    event: { name: "2016 IEEE International Conference on Image Processing (ICIP)", location: "Phoenix, AZ, USA", start: { "date-parts": [[2016, 9, 25]] } },
    "container-title": ["2016 IEEE International Conference on Image Processing (ICIP)"],
    "original-title": [],
    link: [{ URL: "http://xplorestaging.ieee.org/ielx7/7527113/7532277/07533003.pdf?arnumber=7533003", "content-type": "unspecified", "content-version": "vor", "intended-application": "similarity-checking" }],
    deposited: { "date-parts": [[2016, 10, 19]], timestamp: 1476884802000, "date-time": "2016-10-19T14:26:42Z" },
    score: 1,
    resource: { primary: { URL: "http://xplorestaging.ieee.org/xpl/articleDetails.jsp?arnumber=7533003" } },
    "short-title": [],
    subtitle: [],
    subject: [{ ISA: "Computer Networks and Communications", "content-domain": "IEEE", code: "computerNetworksAndCommunications", name: "Computer Networks and Communications" }],
    relation: {},
    reference: [
      { key: "ref10", "doi-asserted-by": "publisher", DOI: "10.1109/CVPR.2006.195" },
      { key: "ref11", unstructured: "N. Wang and D.-Y. Yeung. Learning a deep compact image representation for fast visual tracking. arXiv:1603.06865, 2016.", year: "2016" },
    ],
  }),
  ["10.1109/cvpr.2006.195"]: crossrefWork("10.1109/cvpr.2006.195", {
    "reference-count": 30,
    "references-count": 30,
    publisher: "IEEE",
    "container-title": ["2004 Conference on Computer Vision and Pattern Recognition Workshop (CVPRW'04)"],
    issued: { "date-parts": [[2004, 6]] },
    published: { "date-parts": [[2004, 6]] },
    title: ["Rapid Object Detection using a Boosted Cascade of Simple Features"],
    author: [{ given: "Paul", family: "Viola" }, { given: "Michael", family: "Jones" }],
    page: "511",
    "is-referenced-by-count": 20000,
  }),
};

const ARXIV_ENTRY = `  <entry>
    <id>http://arxiv.org/abs/1602.00763v2</id>
    <title>Simple Online and Realtime Tracking</title>
    <published>2016-02-08T18:41:11Z</published>
    <updated>2017-07-06T17:40:10Z</updated>
    <summary>We describe an approach to online multiple object tracking …</summary>
    <author><name>Alex Bewley</name></author><author><name>Zongyuan Ge</name></author>
    <link href="http://arxiv.org/abs/1602.00763v2" rel="alternate" type="text/html"/>
    <link title="pdf" href="http://arxiv.org/pdf/1602.00763v2" rel="related" type="application/pdf"/>
    <arxiv:doi xmlns:arxiv="http://arxiv.org/schemas/atom">${DOI}</arxiv:doi>
    <category term="cs.CV" scheme="http://arxiv.org/schemas/atom"/>
  </entry>`;

const FEED = (entries: string, total: number) => `<?xml version='1.0' encoding='UTF-8'?>
<feed xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/" xmlns:arxiv="http://arxiv.org/schemas/atom" xmlns="http://www.w3.org/2005/Atom">
<opensearch:totalResults xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/">${total}</opensearch:totalResults>
${entries}
</feed>`;

// ------------------------------------------------------------------ the fake that refuses what the services refused

interface Live {
  env: HttpEnv;
  /** every request, in order */
  calls: string[];
  /** what the Crossref single-work route answers instead of the record */
  break: { crossrefSingle?: "400" | "429" | "503" | "network" | "timeout" };
}

function liveServices(): Live {
  const live: Live = {
    calls: [],
    break: {},
    env: {
      sleep: async () => undefined,
      fetchImpl: (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        live.calls.push(url);
        const u = new URL(url);
        const reply = (status: number, body: unknown, type = "application/json") => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": type } });
        const value = (doi: string) => `https://doi.org/${doi}`;

        // ---------------- OpenAlex
        if (u.origin === "https://api.openalex.org") {
          // "cited_by_count:desc is not a valid parameter": a piece without "=" is a bare value
          for (const piece of u.search === "" ? [] : u.search.slice(1).split("&")) {
            if (!piece.includes("=")) return reply(400, { error: "Invalid query parameters error.", message: `${piece} is not a valid parameter. Valid parameters are: apc_sum, api-key, api_key, cited_by_count_sum, corpus, cursor, filter, format, group-by, group-bys, page, per_page, search, select, sort, …` });
          }
          const select = u.searchParams.get("select");
          /** a work by OpenAlex id, by DOI, or by the DataCite DOI of its arXiv version (which OpenAlex resolves too) */
          const byKey = (key: string): Json | undefined => {
            const decoded = decodeURIComponent(key);
            const byId = OPENALEX.find((w) => w.id === `https://openalex.org/${decoded}`);
            if (!decoded.startsWith("doi:")) return byId;
            const doi = decoded.slice(4).toLowerCase();
            const arxivId = doi.startsWith("10.48550/arxiv.") ? doi.slice("10.48550/arxiv.".length) : null;
            return byId ?? OPENALEX.find((w) => typeof w.doi === "string" && w.doi.toLowerCase() === value(doi).toLowerCase()) ?? (arxivId !== null ? OPENALEX.find((w) => (w.ids as Json).arxiv === arxivId) : undefined);
          };
          const single = /^\/works\/([^/]+)(\/references)?$/u.exec(u.pathname);
          if (single !== null) {
            if (single[2] !== undefined) {
              const work = OPENALEX.find((w) => w.id === `https://openalex.org/${single[1]}`)!;
              return reply(200, {
                references: (work.referenced_works as string[]).map((id) => {
                  const cited = OPENALEX.find((w) => w.id === id)!;
                  return { raw_reference_string: null, raw_doi: cited.doi, match_score: 1, work_id: id, cited_by_count: cited.cited_by_count, author: "1st" };
                }),
              });
            }
            const work = byKey(single[1]!);
            if (work === undefined) return reply(404, { error: "Not Found", message: `Work ${decodeURIComponent(single[1]!)} not found` });
            return reply(200, selectOnly(work, select));
          }
          if (u.pathname === "/works") {
            const filter = u.searchParams.get("filter") ?? "";
            let results: Json[];
            if (filter.startsWith("openalex:")) {
              const ids = filter.slice("openalex:".length).split("|");
              results = ids.map((id) => OPENALEX.find((w) => w.id === `https://openalex.org/${id}`)).filter((w): w is Json => w !== undefined);
            } else if (filter.startsWith("cites:")) {
              const citing = filter.slice("cites:".length);
              results = OPENALEX.filter((w) => (w.referenced_works as string[]).includes(`https://openalex.org/${citing}`));
              if (u.searchParams.get("sort") === "cited_by_count:desc") results = [...results].sort((a, b) => (b.cited_by_count as number) - (a.cited_by_count as number));
            } else results = OPENALEX.slice(0, 2);
            return reply(200, { meta: { count: results.length, db_response_time_ms: 20, page: Number(u.searchParams.get("page") ?? 1), per_page: Number(u.searchParams.get("per_page") ?? 25), cost_usd: 0.0001, x_query: { oql: "get works", url: u.pathname + u.search } }, results: results.map((w) => selectOnly(w, select)) });
          }
          if (u.pathname === "/sources") return reply(200, { meta: { count: 1 }, results: [selectOnly({ id: "https://openalex.org/S4306420303", display_name: "2016 IEEE International Conference on Image Processing (ICIP)", issn_l: "1522-4880", type: "conference", works_count: 1500 }, select)] });
          return reply(404, { error: "Not Found", message: "no such route" });
        }

        // ---------------- Crossref
        if (u.origin === "https://api.crossref.org") {
          const agency = /^\/works\/([^/]+)\/agency$/u.exec(u.pathname);
          if (agency !== null) {
            const doi = decodeURIComponent(agency[1]!).toLowerCase();
            // DataCite registers arXiv preprints and Zenodo records; the rest of the invented DOIs belongs to Crossref
            if (/^10\.(48550|5281)\//u.test(doi)) return reply(200, { status: "ok", "message-type": "work-agency", "message-version": "1.0.0", message: { DOI: doi, agency: { id: "datacite", label: "DataCite" } } });
            return CROSSREF[doi] ? reply(200, { status: "ok", "message-type": "work-agency", "message-version": "1.0.0", message: { DOI: doi, agency: { id: "crossref", label: "Crossref" } } }) : reply(404, "Resource not found.", "text/plain");
          }
          const single = /^\/works\/([^/]+)$/u.exec(u.pathname);
          if (single !== null) {
            // "This route does not support select"
            if (u.searchParams.has("select")) return reply(400, { status: "failed", "message-type": "validation-failure", message: [{ type: "parameter-not-allowed", value: "select", message: "This route does not support select" }] });
            if (live.break.crossrefSingle === "400") return reply(400, { status: "failed", "message-type": "validation-failure", message: [{ type: "parameter-not-allowed", value: "rows", message: "This route does not support rows" }] });
            if (live.break.crossrefSingle === "429") return new Response("Too Many Requests", { status: 429 });
            if (live.break.crossrefSingle === "503") return new Response("Service Unavailable", { status: 503 });
            if (live.break.crossrefSingle === "network") throw new TypeError("fetch failed");
            if (live.break.crossrefSingle === "timeout") {
              const error = new Error("The operation was aborted due to timeout");
              error.name = "TimeoutError";
              throw error;
            }
            const doi = decodeURIComponent(single[1]!).toLowerCase();
            return CROSSREF[doi] ? reply(200, { status: "ok", "message-type": "work", "message-version": "1.0.0", message: CROSSREF[doi] }) : reply(404, "Resource not found.", "text/plain");
          }
          if (u.pathname === "/works") {
            // "Select '…' specified but there is no such select for this route"
            const select = u.searchParams.get("select");
            if (select !== null) {
              for (const name of select.split(",")) {
                if (!CROSSREF_LIST_SELECTS.has(name)) return reply(400, { status: "failed", "message-type": "validation-failure", message: [{ type: "select-not-available", value: name, message: `Select '${name}' specified but there is no such select for this route. Valid selects for this route are: ${[...CROSSREF_LIST_SELECTS].join(", ")}` }] });
              }
            }
            const rows = Number(u.searchParams.get("rows") ?? 0);
            const items = rows > 0 ? [CROSSREF[DOI]!, CROSSREF["10.1109/cvpr.2006.195"]!].slice(0, rows) : [];
            return reply(200, { status: "ok", "message-type": "work-list", "message-version": "1.0.0", message: { query: { "query.bibliographic": u.searchParams.get("query.bibliographic") }, "items-per-page": rows, status: "ok", "total-results": Object.keys(CROSSREF).length, items: items.map((item) => selectOnly(item, select)) } });
          }
          return reply(404, "Resource not found.", "text/plain");
        }

        // ---------------- arXiv
        if (u.origin === "https://export.arxiv.org" && u.pathname === "/api/query") {
          const idList = u.searchParams.get("id_list");
          if (idList !== null) {
            const known = idList.split(",").every((ref) => /^1602\.00763(v[12])?$/u.test(ref));
            return known ? reply(200, FEED(ARXIV_ENTRY, 1), "application/atom+xml") : reply(200, FEED("", 0), "application/atom+xml");
          }
          return reply(200, FEED(ARXIV_ENTRY, 1), "application/atom+xml");
        }
        return reply(404, "no such fake service", "text/plain");
      }) as typeof fetch,
    },
  };
  return live;
}

function setup(): { d: ReturnType<typeof createDiscovery>; live: Live } {
  const live = liveServices();
  const { config } = parseDiscoveryConfig({}, "C:/cache");
  const deps: DiscoveryDeps = { cfg: { ...config, network: ["openalex", "crossref", "arxiv"] }, httpEnv: live.env, cache: null, now: () => new Date("2026-11-28T15:00:00Z") };
  return { d: createDiscovery(deps), live };
}

const sourcesOf = (out: Record<string, unknown>) => (out.sources as Array<Json>).map((s) => [s.source, s.status, s.cache ?? null, s.http_status ?? null]);

describe("the request contract the live services enforced on 2026-11-28", () => {
  it("a search is accepted by all three providers", async () => {
    const { d, live } = setup();
    const out = (await d.discover({ query: "multi-object tracking", yearFrom: 2020, yearTo: 2023, limitPerSource: 5 })) as Record<string, unknown>;
    expect(sourcesOf(out)).toEqual([
      ["openalex", "ok", "miss", null],
      ["arxiv", "ok", "miss", null],
      ["crossref", "ok", "miss", null],
    ]);
    // the same paper is one result: OpenAlex, arXiv and Crossref state the link through the DOI
    const results = out.results as Array<Json>;
    expect(results.map((r) => r.title)).toEqual(["Simple online and realtime tracking", "Simple online and realtime tracking with a deep association metric", "Rapid Object Detection using a Boosted Cascade of Simple Features"]);
    expect((results[0]!.sources as Array<Json>).map((s) => s.source)).toEqual(["openalex", "crossref", "arxiv"]);
    expect(results[0]).toMatchObject({ doi: DOI, arxiv_id: "1602.00763", kind: "published", cited_by_count: 5480, full_text: "declared_open" });
    // only names the list route offers were asked of Crossref
    const crossrefList = live.calls.filter((url) => url.startsWith("https://api.crossref.org/works?"));
    expect(crossrefList).toHaveLength(1);
    for (const name of (new URL(crossrefList[0]!).searchParams.get("select") ?? "").split(",")) expect(CROSSREF_LIST_SELECTS.has(name), name).toBe(true);
  });

  it.each([
    ["cited", "sort=cited_by_count:desc"],
    ["newest", "sort=publication_date:desc"],
  ] as const)("the sort order reaches OpenAlex as a parameter (sort: %s)", async (sort, expected) => {
    const { d, live } = setup();
    const out = (await d.discover({ query: "tracking", sort })) as Record<string, unknown>;
    expect(sourcesOf(out).map((s) => [s[0], s[1]])).toEqual([
      ["openalex", "ok"],
      ["arxiv", "ok"],
      ["crossref", "ok"],
    ]);
    expect(live.calls.find((url) => url.startsWith("https://api.openalex.org/works?"))).toContain(`&${expected}&`);
  });

  it("the works a paper cites are asked for by name and are found; the citing works come most cited first", async () => {
    const { d, live } = setup();
    const refs = (await d.trace({ id: DOI, direction: "references" })) as Record<string, unknown>;
    expect(refs.status).toBe("ok");
    expect(sourcesOf(refs)).toEqual([
      ["openalex", "ok", "miss", null],
      ["crossref", "ok", "miss", null],
    ]);
    const [oa, cr] = refs.sources as Array<Json>;
    expect(oa).toMatchObject({ total: 2, returned: 2, printed_reference_list: { lines: 2, linked: 2, unlinked: 0 } });
    expect((oa!.items as Array<Json>).map((item) => item.doi)).toEqual(["10.1109/cvpr.2006.195", "10.1109/cvpr.2016.91"]);
    // Crossref: the deposited reference list of the whole record, one line with a DOI and one without
    expect(cr).toMatchObject({ total: 2, returned: 2, unlinked: 1 });
    expect((cr!.items as Array<Json>).map((item) => [item.matched, item.doi])).toEqual([
      [true, "10.1109/cvpr.2006.195"],
      [false, null],
    ]);
    // a line the publisher deposited with a DOI only says so, instead of showing an empty string
    expect((cr!.items as Array<Json>).map((item) => item.citation)).toEqual(["(deposited with a DOI only; no text)", "N. Wang and D.-Y. Yeung. Learning a deep compact image representation for fast visual tracking. arXiv:1603.06865, 2016."]);
    const workCalls = live.calls.filter((url) => /^https:\/\/api\.openalex\.org\/works\/[^/?]+(\?|$)/u.test(url));
    expect(new URL(workCalls[0]!).searchParams.get("select")?.split(",")).toContain("referenced_works");
    // the single-work route of Crossref takes no select
    expect(live.calls.filter((url) => /^https:\/\/api\.crossref\.org\/works\/10\./u.test(url)).every((url) => !new URL(url).searchParams.has("select"))).toBe(true);

    const citing = (await d.trace({ id: DOI, direction: "citing", sources: ["openalex"] })) as Record<string, unknown>;
    expect(citing.status).toBe("ok");
    expect((citing.sources as Array<Json>)[0]).toMatchObject({ source: "openalex", status: "ok", total: 1, returned: 1 });
    expect(((citing.sources as Array<Json>)[0]!.items as Array<Json>).map((item) => item.doi)).toEqual(["10.1109/icip.2017.8296962"]);
    expect(live.calls.at(-1)).toContain("filter=cites:W2252355370&sort=cited_by_count:desc");
  });

  it("one paper by arXiv id is answered by all three providers and joined by the DOI each of them states", async () => {
    const { d } = setup();
    const out = (await d.resolve({ id: "arXiv:1602.00763" })) as Record<string, unknown>;
    expect(out.status).toBe("ok");
    expect(sourcesOf(out)).toEqual([
      ["openalex", "ok", "miss", null],
      ["arxiv", "ok", "miss", null],
      ["crossref", "ok", "miss", null],
    ]);
    const match = (out.matches as Array<Json>)[0]!;
    expect(match.match).toEqual({ basis: "arxiv", exact: true });
    expect((match.record as Json).sources).toEqual([
      { source: "openalex", id: "W2252355370", url: "https://openalex.org/W2252355370", raw_type: "conference-paper" },
      { source: "crossref", id: DOI, url: `https://doi.org/${DOI}`, raw_type: "proceedings-article" },
      { source: "arxiv", id: "1602.00763v2", url: "https://arxiv.org/abs/1602.00763v2", raw_type: "preprint" },
    ]);
    // the leading record is OpenAlex's (the published article): its facts are shown
    expect(match.record).toMatchObject({ title: "Simple online and realtime tracking", reference_count: 2, venue: "2016 IEEE International Conference on Image Processing (ICIP)", pages: "3464-3468" });
    // the copies are the ones OpenAlex and arXiv declare; the similarity-checking link of the publisher is not one
    const copies = (match.record as Json).oa_sources as Array<Json>;
    expect(copies[0]).toMatchObject({ host: "arxiv.org", pdf_url: "https://arxiv.org/pdf/1602.00763", declared_by: "openalex" });
    expect(copies.map((copy) => copy.declared_by)).toEqual(["openalex", "arxiv"]);
    expect(JSON.stringify(copies)).not.toContain("xplorestaging");
  });

  it("a DOI nobody holds is not_found; a DOI of another registration agency says which one", async () => {
    const { d, live } = setup();
    const unknown = (await d.resolve({ id: "10.9999/x-literature-mcp-does-not-exist", sources: ["crossref"] })) as Record<string, unknown>;
    expect(unknown.status).toBe("not_found");
    expect(sourcesOf(unknown)).toEqual([["crossref", "not_found", null, 404]]);
    expect(live.calls.filter((url) => url.includes("/agency"))).toHaveLength(1);

    live.calls.length = 0;
    const elsewhere = (await d.resolve({ id: "10.5281/zenodo.1234567", sources: ["crossref"] })) as Record<string, unknown>;
    expect(elsewhere.status).toBe("not_found");
    expect((elsewhere.sources as Array<Json>)[0]).toMatchObject({ source: "crossref", status: "not_found", http_status: 404, message: "the DOI is registered with DataCite, not with Crossref; use OpenAlex or arXiv for it" });
    // an arXiv DOI is recognised as such before any request: nothing is asked of Crossref
    live.calls.length = 0;
    const arxivDoi = (await d.resolve({ id: "10.48550/arxiv.1602.00763", sources: ["crossref"] })) as Record<string, unknown>;
    expect((arxivDoi.sources as Array<Json>)[0]).toMatchObject({ source: "crossref", status: "not_covered" });
    expect(live.calls).toEqual([]);
  });

  it.each([
    ["400", "invalid_query"],
    ["429", "rate_limited"],
    ["503", "http_error"],
    ["network", "network_error"],
    ["timeout", "timeout"],
  ] as const)("when Crossref answers %s for a DOI it holds, that is what is reported — never 'not found'", async (failure, expected) => {
    const { d, live } = setup();
    live.break.crossrefSingle = failure;
    const out = (await d.resolve({ id: DOI, sources: ["crossref"] })) as Record<string, unknown>;
    const status = (out.sources as Array<Json>)[0]!;
    expect(status.status, JSON.stringify(status)).toBe(expected);
    expect(status.status).not.toBe("not_found");
    expect(JSON.stringify(out)).not.toContain("not with Crossref");
    // the registration agency was not asked: a failed request is not a missing record
    expect(live.calls.some((url) => url.includes("/agency"))).toBe(false);
  });

  it("a search result from Crossref carries no reference count (the list route does not offer the field), a single record does", async () => {
    const { d, live } = setup();
    const single = (await d.resolve({ id: DOI, sources: ["crossref"] })) as Record<string, unknown>;
    expect((single.matches as Array<Json>)[0]!.record).toMatchObject({ reference_count: 2 });
    live.calls.length = 0;
    const search = (await d.discover({ query: "tracking", sources: ["crossref"] })) as Record<string, unknown>;
    expect(sourcesOf(search)).toEqual([["crossref", "ok", "miss", null]]);
    const first = (search.results as Array<Json>)[0]!;
    expect(first).toMatchObject({ title: "Simple online and realtime tracking", cited_by_count: 3881 });
    expect(first.reference_count ?? null).toBeNull();
  });
});
