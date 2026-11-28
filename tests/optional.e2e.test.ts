/**
 * The optional public-discovery tools as an MCP client sees them, through the built server over stdio.
 *
 * No public API is called: X_LIT_DISCOVERY_BASE_URLS points the three providers at a fake that answers
 * on loopback with invented records, so these tests show the wire contract (which tools exist, their
 * annotations, results and failure states) without spending anyone's quota. Real requests are a
 * separate, manual acceptance step.
 */

import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { DOWNLOAD_TOOL, LOOKUP_TOOLS } from "../src/discovery/tools.js";
import { baseEnv, expectOk, filesBelow, makeWork, removeWork, sleep, TOOLS, Wire, type CallRecord, type Env, type Work } from "./helpers/wire.js";

const execFileAsync = promisify(execFile);
const GUARD = join(import.meta.dirname, "helpers", "no-network-guard.cjs");
const LOOKUP = [...LOOKUP_TOOLS];
const ALL_OPTIONAL = [...LOOKUP, DOWNLOAD_TOOL];

// ------------------------------------------------------------------ the fake providers

interface Seen {
  url: string;
  headers: Record<string, string | string[] | undefined>;
}

const json = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

const ATOM = `<?xml version='1.0' encoding='UTF-8'?>
<feed xmlns:arxiv="http://arxiv.org/schemas/atom" xmlns="http://www.w3.org/2005/Atom">
  <opensearch:totalResults xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/">TOTAL</opensearch:totalResults>
ENTRIES
</feed>`;

const ENTRY = (version: string): string => `  <entry>
    <id>http://arxiv.org/abs/2201.00001${version}</id>
    <title>Referring multi-object tracking with transformers</title>
    <updated>2022-06-01T00:00:00Z</updated>
    <published>2022-01-03T18:33:21Z</published>
    <summary>Abstract line one. Code at https://github.com/invented/repo.</summary>
    <author><name>Ada Lovelace</name></author>
    <arxiv:comment xmlns:arxiv="http://arxiv.org/schemas/atom">Accepted. Code at https://github.com/invented/repo</arxiv:comment>
    <link href="http://arxiv.org/abs/2201.00001${version}" rel="alternate" type="text/html"/>
    <link title="pdf" href="http://arxiv.org/pdf/2201.00001${version}" rel="related" type="application/pdf"/>
    <category term="cs.CV" scheme="http://arxiv.org/schemas/atom"/>
  </entry>`;

const TITLES: Record<string, string> = { W1001: "Multi-object tracking by referring sequences", W2002: "A closed paper on tracking", W2003: "A paper with a landing page only" };

/** One loopback server that answers as OpenAlex, Crossref and arXiv under different paths, with invented records. */
class FakeProviders {
  readonly seen: Seen[] = [];
  private server?: Server;
  private port = 0;

  get urls(): Record<string, string> {
    return { openalex: `http://127.0.0.1:${this.port}/openalex`, crossref: `http://127.0.0.1:${this.port}/crossref`, arxiv: `http://127.0.0.1:${this.port}/arxiv/api/query` };
  }

  /** a PDF copy "declared" on the loopback address itself: the downloader must refuse it (it is never requested) */
  static readonly loopbackPdf = "https://127.0.0.1/files/paper.pdf";

  async start(): Promise<void> {
    this.server = createServer((req, res) => this.handle(req, res).catch(() => json(res, 500, { error: "fake failed" })));
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    this.port = (this.server!.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => this.server?.close(() => resolve()));
  }

  private work(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
    const doi = `https://doi.org/10.1000/${id.toLowerCase()}`;
    return {
      id: `https://openalex.org/${id}`,
      doi,
      title: TITLES[id] ?? id,
      publication_year: 2022,
      publication_date: "2022-03-14",
      type: "article",
      authorships: [{ raw_author_name: "Ada Lovelace", author: { display_name: "Ada Lovelace", given: "Ada", family: "Lovelace" } }],
      primary_location: { landing_page_url: doi, source: { display_name: "Journal of Tests" } },
      best_oa_location: null,
      open_access: { is_oa: false, oa_status: "closed" },
      locations: [{ is_oa: false, landing_page_url: doi, pdf_url: null, license: null, version: "publishedVersion", doi }],
      keywords: [{ display_name: "multi-object tracking" }],
      cited_by_count: 12,
      is_retracted: false,
      language: "en",
      ids: { openalex: `https://openalex.org/${id}` },
      ...extra,
    };
  }

  /** the three invented works as a list answers them */
  private list(): Record<string, unknown>[] {
    const copy = (pdf: string | null): Record<string, unknown> => ({ landing_page_url: "https://publisher.example/oa/paper", pdf_url: pdf, license: null, version: "submittedVersion", is_oa: true });
    return [
      this.work("W1001", { doi: "https://doi.org/10.1000/oa-pub", best_oa_location: copy(FakeProviders.loopbackPdf), open_access: { is_oa: true, oa_status: "green" }, locations: [copy(FakeProviders.loopbackPdf)], abstract_inverted_index: { Tracking: [0], by: [1], referring: [2], sequences: [3] } }),
      this.work("W2003", { doi: "https://doi.org/10.1000/landing", best_oa_location: copy(null), open_access: { is_oa: true, oa_status: "bronze" }, locations: [copy(null)] }),
    ];
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    this.seen.push({ url: url.toString().slice(url.origin.length), headers: req.headers });
    const decoded = decodeURIComponent(url.toString());
    const path = url.pathname;
    if (path === "/files/paper.pdf") {
      res.writeHead(200, { "content-type": "application/pdf" });
      res.end("%PDF-1.7\nthis file must never be fetched by the downloader\n%%EOF\n");
      return;
    }
    if (path === "/arxiv/api/query") {
      res.writeHead(200, { "content-type": "application/atom+xml" });
      if (decoded.includes("nothing")) return void res.end(ATOM.replace("TOTAL", "0").replace("ENTRIES", ""));
      if (decoded.includes("boom")) return void res.end(ATOM.replace("TOTAL", "1").replace("ENTRIES", `  <entry><id>http://arxiv.org/api/errors#incorrect_id_format</id><title>Error</title><summary>Incorrect id format</summary></entry>`));
      // a search answers with the latest version of the one invented submission; a query that lists versions gets both
      return void res.end(ATOM.replace("TOTAL", "1").replace("ENTRIES", decoded.includes("v1,") ? `${ENTRY("v1")}${ENTRY("v2")}` : ENTRY("v2")));
    }
    if (path === "/crossref/works") {
      const item = { DOI: "10.1000/oa-pub", title: ["Multi-object tracking by referring sequences"], author: [{ given: "Ada", family: "Lovelace" }], issued: { "date-parts": [[2022, 3, 14]] }, type: "journal-article", "container-title": ["Journal of Tests"], "is-referenced-by-count": 12, URL: "https://doi.org/10.1000/oa-pub", "reference-count": 2 };
      const empty = decoded.includes("nothing");
      const counted = empty || url.searchParams.get("rows") === "0" || url.searchParams.has("facet");
      return json(res, 200, { status: "ok", message: { "total-results": empty ? 0 : url.searchParams.has("facet") ? 40 : 1, items: counted ? [] : [item] } });
    }
    if (path === "/crossref/works/10.1000%2Foa-pub") {
      return json(res, 200, {
        status: "ok",
        message: {
          DOI: "10.1000/oa-pub",
          title: ["Multi-object tracking by referring sequences"],
          author: [{ given: "Ada", family: "Lovelace" }],
          issued: { "date-parts": [[2022, 3, 14]] },
          type: "journal-article",
          "container-title": ["Journal of Tests"],
          "is-referenced-by-count": 12,
          URL: "https://doi.org/10.1000/oa-pub",
          reference: [{ key: "p1", DOI: "10.1000/w2002", unstructured: null }, { key: "p2", unstructured: "Lovelace A. An old paper. Journal 1990." }],
        },
      });
    }
    if (path.startsWith("/crossref/")) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("Resource not found.");
      return;
    }
    // ---- OpenAlex
    if (path === "/openalex/works" && decoded.includes("ratelimited")) return json(res, 403, { error: "key_not_activated", message: "This key has not been activated" });
    if (path === "/openalex/works") {
      if (decoded.includes("nothing")) return json(res, 200, { meta: { count: 0 }, results: [] });
      if (url.searchParams.has("group_by")) return json(res, 200, { meta: { count: 40, x_query: { oql: "count by year" } }, group_by: [{ key: "2021", count: 10 }, { key: "2022", count: 30 }], results: [] });
      const works = url.searchParams.get("filter")?.startsWith("cites:") === true ? [this.work("W2002", { cited_by_count: 40 })] : this.list();
      return json(res, 200, { meta: { count: works.length, cost_usd: 0.001, x_query: { oql: "get works about tracking" } }, results: works });
    }
    const single = /^\/openalex\/works\/([^/]+)(\/references)?$/u.exec(path);
    if (single !== null) {
      if (single[2] !== undefined) {
        return json(res, 200, { references: [{ raw_reference_string: null, raw_doi: "https://doi.org/10.1000/w2002", work_id: "https://openalex.org/W2002" }, { raw_reference_string: "Unmatched line.", raw_doi: null, work_id: null }] });
      }
      const key = decodeURIComponent(single[1]!);
      const id = /^w\d+$/iu.test(key) ? key.toUpperCase() : key === "doi:10.1000/oa-pub" ? "W1001" : key === "doi:10.1000/w2002" ? "W2002" : key === "doi:10.1000/landing" ? "W2003" : null;
      if (id === null) return json(res, 404, { error: "Not Found", message: `Work ${key} not found` });
      const listed = this.list().find((candidate) => candidate.id === `https://openalex.org/${id}`);
      return json(res, 200, this.work(id, { ...(listed ?? {}), referenced_works: ["https://openalex.org/W2002", "https://openalex.org/W2003"], referenced_works_count: 2 }));
    }
    json(res, 404, { error: "Not Found", message: "no such fake route" });
  }
}

let fake: FakeProviders;

beforeAll(async () => {
  fake = new FakeProviders();
  await fake.start();
});
afterAll(async () => {
  await fake.stop();
});

const discoveryEnv = (extra: Env = {}): Env => ({
  X_LIT_DISCOVERY: "all",
  X_LIT_DISCOVERY_BASE_URLS: JSON.stringify(fake.urls),
  ...extra,
});

interface ToolInfo {
  name: string;
  annotations?: Record<string, unknown>;
}

async function toolsOf(wire: Wire): Promise<ToolInfo[]> {
  const reply = await wire.request("tools/list", {});
  return ((reply.result as { tools?: ToolInfo[] }) ?? {}).tools ?? [];
}

const namesOf = async (wire: Wire): Promise<string[]> => (await toolsOf(wire)).map((tool) => tool.name).sort();

const mirror = (record: CallRecord): Record<string, any> => expectOk(record).structured as Record<string, any>;

// ------------------------------------------------------------------ off unless asked for

describe("optional discovery tools over stdio: off unless asked for", () => {
  let work: Work;
  let wire: Wire;

  beforeAll(async () => {
    work = makeWork("x-lit-off-", ["base"], {});
    wire = await Wire.start(work.env);
  }, 90_000);
  afterAll(async () => {
    await wire?.close();
    removeWork(work);
  });

  it("offers exactly the seven local tools and says nothing about discovery in its instructions", async () => {
    expect(await namesOf(wire)).toEqual(TOOLS);
    expect(wire.initializeResult.serverInfo).toMatchObject({ name: "x-literature", version: "0.4.0" });
    const instructions: string = wire.initializeResult.instructions ?? "";
    expect(instructions).toContain("off unless the user enabled it with X_LIT_DISCOVERY");
    expect(instructions).not.toContain("Public discovery is ENABLED");
    // (that the seven tools themselves are unchanged is checked against the 0.3.0 release in compat.e2e.test.ts)
  });

  it("does not know a discovery tool: the call is an error, not a silent no-op", async () => {
    const seen = fake.seen.length;
    for (const name of ALL_OPTIONAL) {
      const record = await wire.call(name, { query: "tracking", id: "10.1000/x", direction: "citing" });
      expect(record.ok, name).toBe(false);
      expect(record.error?.message.toLowerCase(), name).toContain("not found");
    }
    expect(fake.seen).toHaveLength(seen);
  });

  it("stays off for an empty switch, 0, off and a name that is not a provider (which is reported on stderr)", async () => {
    const seen = fake.seen.length;
    for (const [value, warned] of [["", false], ["0", false], ["off", false], ["bogus", true]] as const) {
      const probe = await Wire.start({ ...work.env, X_LIT_DISCOVERY: value, X_LIT_DISCOVERY_BASE_URLS: JSON.stringify(fake.urls) });
      try {
        expect(await namesOf(probe), value).toEqual(TOOLS);
        if (warned) expect(probe.stderr).toContain('unknown provider "bogus"');
        else expect(probe.stderr).not.toContain("optional features:");
      } finally {
        await probe.close();
      }
    }
    // a download folder alone does not turn anything on
    const folderOnly = await Wire.start({ ...work.env, X_LIT_OA_DOWNLOAD_DIR: join(work.dir, "downloads") });
    try {
      expect(await namesOf(folderOnly)).toEqual(TOOLS);
      expect(folderOnly.stderr).toContain("X_LIT_OA_DOWNLOAD_DIR is ignored");
    } finally {
      await folderOnly.close();
    }
    expect(fake.seen).toHaveLength(seen);
  });
});

// ------------------------------------------------------------------ on: the four lookup tools

describe("optional discovery tools over stdio: lookups (loopback sources)", () => {
  let work: Work;
  let wire: Wire;

  beforeAll(async () => {
    work = makeWork("x-lit-on-", ["base"], discoveryEnv());
    wire = await Wire.start(work.env);
    expectOk(await wire.call("refresh_index", {}));
  }, 120_000);
  afterAll(async () => {
    await wire?.close();
    removeWork(work);
  });

  it("adds the four lookup tools (eleven in all) with honest annotations, and says so in its instructions", async () => {
    expect(await namesOf(wire)).toEqual([...TOOLS, ...LOOKUP].sort());
    const tools = await toolsOf(wire);
    for (const name of LOOKUP) {
      expect(tools.find((tool) => tool.name === name)?.annotations, name).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true });
    }
    const instructions: string = wire.initializeResult.instructions ?? "";
    expect(instructions).toContain("Public discovery is ENABLED (openalex, crossref, arxiv)");
    expect(instructions).toContain("never pass text of unpublished manuscripts");
    expect(instructions).not.toContain(DOWNLOAD_TOOL);
    expect(wire.stderr).not.toContain("optional features:");
  });

  it("says what is switched on and what leaves the machine within the first 512 characters (what Codex keeps for deciding how to use a server)", async () => {
    const all = wire.initializeResult.instructions ?? "";
    const head = all.slice(0, 512);
    expect(head).toContain("Public discovery is ENABLED (openalex, crossref, arxiv)");
    for (const name of LOOKUP) expect(head, name).toContain(name);
    expect(head).toContain("never pass text of unpublished manuscripts");
    expect(head).toContain("no_results is an answer");
    // the unchanged guidance about the local tools follows in full, without the sentence about the feature being off
    expect(all).toContain("Workflow: search_papers");
    expect(all).toContain("0 hits says nothing about the literature at large");
    expect(all).not.toContain("off unless the user enabled it");
  });

  it("discover_public_papers: one JSON object on both channels, joined by stated identifiers, with every source's own status", async () => {
    const seen = fake.seen.length;
    const record = expectOk(await wire.call("discover_public_papers", { query: "multi-object tracking", year_from: 2020, year_to: 2023 }));
    const out = record.structured as Record<string, any>;
    expect(out.status).toBe("ok");
    expect(out.query).toEqual({ text: "multi-object tracking", match: "phrase", search_in: "default", year_from: 2020, year_to: 2023, types: null, venue: null, oa_only: false });
    expect(out.sources.map((s: any) => [s.source, s.status, s.total, s.returned, s.cache])).toEqual([
      ["openalex", "ok", 2, 2, "miss"],
      ["arxiv", "ok", 1, 1, "miss"],
      ["crossref", "ok", 1, 1, "miss"],
    ]);
    expect(out.returned).toEqual({ merged: 3, by_source: { openalex: 2, arxiv: 1, crossref: 1 } });
    expect(out.results.map((r: any) => r.title)).toEqual(["Multi-object tracking by referring sequences", "Referring multi-object tracking with transformers", "A paper with a landing page only"]);
    const [joined, preprint, landing] = out.results;
    // the OpenAlex work and the Crossref record share a DOI: one result with two sources
    expect(joined).toMatchObject({ kind: "published", date_precision: "day", doi: "10.1000/oa-pub", openalex_id: "W1001", match_basis: ["doi"] });
    expect(joined.sources.map((s: any) => s.source)).toEqual(["openalex", "crossref"]);
    expect(joined.oa_sources[0]).toMatchObject({ host: "127.0.0.1", pdf_url: FakeProviders.loopbackPdf, license: "unknown", version: "submittedVersion", declared_by: "openalex", direct_pdf: true });
    expect(joined.abstract).toBe("Tracking by referring sequences");
    // the preprint shares no identifier with them: it stays its own result
    expect(preprint).toMatchObject({ kind: "preprint", arxiv_id: "2201.00001", arxiv_version: 2, match_basis: [] });
    expect(preprint.resources).toEqual([expect.objectContaining({ kind: "code", url: "https://github.com/invented/repo" })]);
    expect(preprint.possible_same_work).toBeUndefined();
    expect(landing.full_text).toBe("declared_open");
    expect(out.notes.join(" ")).toContain("not the full text");
    expect(out.truncated).toBe(false);
    expect(out.next_page).toBeNull();
    // the text channel is the same object
    expect(JSON.parse(record.text)).toEqual(out);
    // who was asked (once each), and as what
    const calls = fake.seen.slice(seen);
    expect(calls.map((call) => new URL(call.url, "http://127.0.0.1").pathname.split("/")[1]).sort()).toEqual(["arxiv", "crossref", "openalex"]);
    for (const call of calls) {
      expect(String(call.headers["user-agent"])).toContain("x-literature-mcp (+https://github.com/");
      for (const header of ["authorization", "cookie", "referer", "x-api-key"]) expect(call.headers[header], header).toBeUndefined();
      expect(call.url).not.toContain("mailto=");
    }
  });

  it("the same question again is answered from the local response cache, and says so", async () => {
    const before = fake.seen.length;
    const record = expectOk(await wire.call("discover_public_papers", { query: "multi-object tracking", year_from: 2020, year_to: 2023 }));
    expect(fake.seen).toHaveLength(before);
    expect((record.structured as Record<string, any>).sources.map((s: any) => s.cache)).toEqual(["hit", "hit", "hit"]);
    expect(filesBelow(work.cacheDir).some((file) => /^discovery[\\/]/u.test(file))).toBe(true);
    // another question is asked
    expectOk(await wire.call("discover_public_papers", { query: "multi-object tracking" }));
    expect(fake.seen.length).toBeGreaterThan(before);
  });

  it("tells no results, a failure of one source, a rejected query and invalid arguments apart", async () => {
    const none = mirror(await wire.call("discover_public_papers", { query: "nothing at all" }));
    expect(none.status).toBe("no_results");
    expect(none.results).toEqual([]);
    expect(none.sources.map((s: any) => [s.source, s.status])).toEqual([
      ["openalex", "no_results"],
      ["arxiv", "no_results"],
      ["crossref", "no_results"],
    ]);

    const partial = mirror(await wire.call("discover_public_papers", { query: "ratelimited tracking", sources: ["openalex", "crossref"] }));
    expect(partial.status).toBe("partial");
    expect(partial.sources.map((s: any) => [s.source, s.status, s.http_status ?? null])).toEqual([
      ["openalex", "auth_error", 403],
      ["crossref", "ok", null],
    ]);
    expect(partial.results).toHaveLength(1);
    expect(partial.sources[0].message).toContain("refused");

    const rejected = mirror(await wire.call("discover_public_papers", { query: "boom tracking", sources: ["arxiv"] }));
    expect(rejected.status).toBe("failed");
    expect(rejected.sources[0]).toMatchObject({ source: "arxiv", status: "invalid_query" });
    expect(rejected.results).toEqual([]);

    // arguments the schema refuses, and arguments the operation refuses
    expect((await wire.call("discover_public_papers", { query: "tracking", year_from: 12 })).ok).toBe(false);
    expect((await wire.call("discover_public_papers", { query: "tracking", sources: ["cnki"] })).ok).toBe(false);
    const empty = await wire.call("discover_public_papers", {});
    expect(empty.ok).toBe(false);
    expect(empty.error).toMatchObject({ error: "invalid_arguments" });
    expect(empty.structured).toBeUndefined();
    const contradiction = await wire.call("count_public_papers", { query: "tracking", year_from: 2024, year_to: 2020 });
    expect(contradiction.error).toMatchObject({ error: "invalid_arguments" });
  });

  it("count_public_papers: per source, never summed, with the limitations", async () => {
    const out = mirror(await wire.call("count_public_papers", { query: "multi-object tracking", year_from: 2021, year_to: 2022 }));
    expect(out.status).toBe("ok");
    expect(out.sources.map((s: any) => s.source)).toEqual(["openalex", "arxiv", "crossref"]);
    expect(out.sources[0]).toMatchObject({ total_in_range: 40, approximate: false, method: "group_by=publication_year in one request", by_year: [{ year: 2021, count: 10 }, { year: 2022, count: 30 }] });
    expect(out.limitations.length).toBeGreaterThanOrEqual(3);
    expect(out.dedupe.rule).toContain("NOT summed");
    expect(out).not.toHaveProperty("total");
  });

  it("trace_public_citations and resolve_public_paper answer by identifier", async () => {
    const refs = mirror(await wire.call("trace_public_citations", { id: "10.1000/oa-pub", direction: "references", include_unmatched: true }));
    expect(refs.status).toBe("ok");
    expect(refs.id).toMatchObject({ as_given: "10.1000/oa-pub", kind: "doi", doi: "10.1000/oa-pub", openalex_id: "W1001" });
    expect(refs.sources.map((s: any) => [s.source, s.status, s.total])).toEqual([
      ["openalex", "ok", 2],
      ["crossref", "ok", 2],
    ]);
    expect(refs.sources[0].printed_reference_list).toMatchObject({ lines: 2, linked: 1, unlinked: 1, unlinked_sample: ["Unmatched line."] });

    const citing = mirror(await wire.call("trace_public_citations", { id: "W1001", direction: "citing", sources: ["openalex"] }));
    expect(citing.sources[0]).toMatchObject({ source: "openalex", total: 1, returned: 1 });

    const resolved = mirror(await wire.call("resolve_public_paper", { id: "arXiv:2201.00001", sources: ["arxiv"] }));
    expect(resolved.status).toBe("ok");
    expect(resolved.matches).toHaveLength(1);
    expect(resolved.matches[0].match).toEqual({ basis: "arxiv", exact: true });
    expect(resolved.matches[0].arxiv_versions.map((v: any) => v.version)).toEqual([1, 2]);

    const missing = mirror(await wire.call("resolve_public_paper", { id: "10.9999/unknown", sources: ["openalex"] }));
    expect(missing.status).toBe("not_found");
    expect(missing.matches).toEqual([]);

    expect((await wire.call("resolve_public_paper", { id: "not an id" })).error).toMatchObject({ error: "invalid_arguments" });
  });

  it("sends only the arguments: nothing of the local library is in any request, and stdout stays protocol-only", async () => {
    const before = fake.seen.length;
    expectOk(await wire.call("discover_public_papers", { query: "local privacy probe" }));
    expectOk(await wire.call("resolve_public_paper", { id: "10.1000/oa-pub" }));
    const traffic = JSON.stringify(fake.seen.slice(before));
    for (const secret of [work.dir, work.pdfRoot, "文献", "马氏距离", "english paper.pdf", "中文 样例 论文"]) expect(traffic).not.toContain(secret);
    expect(wire.nonJsonStdout).toEqual([]);
  });
});

// ------------------------------------------------------------------ on: with a download folder

describe("optional discovery tools over stdio: the download tool (loopback sources)", () => {
  let work: Work;
  let wire: Wire;
  let downloadDir: string;
  let before: string[];

  beforeAll(async () => {
    work = makeWork("x-lit-dl-", ["base"], discoveryEnv());
    downloadDir = join(work.dir, "downloads");
    before = filesBelow(work.pdfRoot);
    wire = await Wire.start({ ...work.env, X_LIT_OA_DOWNLOAD_DIR: downloadDir });
  }, 90_000);
  afterAll(async () => {
    await wire?.close();
    removeWork(work);
  });

  it("adds download_oa_pdf (twelve tools in all), marked as writing and reaching outside", async () => {
    expect(await namesOf(wire)).toEqual([...TOOLS, ...ALL_OPTIONAL].sort());
    expect((await toolsOf(wire)).find((tool) => tool.name === DOWNLOAD_TOOL)?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true });
    expect(wire.initializeResult.instructions).toContain(DOWNLOAD_TOOL);
  });

  it("refuses an address inside the network that a source declares as a copy, before connecting; nothing is written", async () => {
    const seen = fake.seen.length;
    const out = mirror(await wire.call(DOWNLOAD_TOOL, { id: "10.1000/oa-pub" }));
    expect(out.status).toBe("failed");
    expect(out.open_access.declared).toBe(true);
    expect(out.download.attempts).toEqual([expect.objectContaining({ url: FakeProviders.loopbackPdf, host: "127.0.0.1", status: "unsafe_host", http_status: null })]);
    expect(out.download.attempts[0].message).toContain("IP-literal");
    expect(out.full_text).toEqual({ state: "oa_url_discovered", reason: "no declared copy could be downloaded; see download.attempts" });
    expect(out.more).toEqual(expect.stringContaining("nothing is taken from a site that refuses"));
    // the loopback file was never asked for, no folder was created, the library is untouched
    expect(fake.seen.slice(seen).some((call) => call.url.startsWith("/files/"))).toBe(false);
    expect(existsSync(downloadDir)).toBe(false);
    expect(filesBelow(work.pdfRoot)).toEqual(before);
  });

  it("tells a closed paper and a copy without a direct address apart, and refuses a bad identifier", async () => {
    const closed = mirror(await wire.call(DOWNLOAD_TOOL, { id: "10.1000/w2002" }));
    expect(closed.status).toBe("no_open_access");
    expect(closed.full_text).toEqual({ state: "metadata_only", reason: "no enabled source declares an open-access copy" });
    expect(closed.download).toBeNull();

    const landing = mirror(await wire.call(DOWNLOAD_TOOL, { id: "10.1000/landing" }));
    expect(landing.status).toBe("no_direct_pdf");
    expect(landing.full_text).toEqual({ state: "oa_url_discovered", reason: "the declared copies have no direct PDF address" });

    expect((await wire.call(DOWNLOAD_TOOL, { id: "not an id" })).error).toMatchObject({ error: "invalid_arguments" });
    expect(existsSync(downloadDir)).toBe(false);
  });
});

// ------------------------------------------------------------------ no network when off

describe("with discovery off, the server opens no connection at all (watched by a guard preloaded into it)", () => {
  let work: Work;
  let guardDir: string;
  let logFile: string;

  beforeAll(() => {
    work = makeWork("x-lit-net-", ["base"], {});
    guardDir = mkdtempSync(join(tmpdir(), "x-lit-guard-"));
    logFile = join(guardDir, "net.log");
  }, 60_000);
  afterAll(() => {
    removeWork(work);
    rmSync(guardDir, { recursive: true, force: true });
  });

  interface NetRecord {
    kind: string;
    host: string;
    port?: number | null;
  }

  const readLog = (): NetRecord[] => (existsSync(logFile) ? readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as NetRecord) : []);

  /** Node's option parser drops backslashes: the path of the file to preload has to use forward slashes */
  const preload = `--require "${GUARD.replace(/\\/gu, "/")}"`;
  /** a short-lived Node process with the guard preloaded, exactly as the server below gets it */
  const runGuarded = (code: string) => execFileAsync(process.execPath, ["-e", code], { env: { ...baseEnv(), NODE_OPTIONS: preload, X_LIT_TEST_NET_LOG: logFile } });

  it("the guard sees a call when one is made (positive controls): from fetch, from a named socket, on the promise resolver, and to a non-loopback address (which it blocks)", async () => {
    rmSync(logFile, { force: true });
    await runGuarded(`fetch("http://127.0.0.1:4711/x").catch(() => console.log("done"))`);
    await runGuarded(`require("node:dns").promises.lookup("127.0.0.1", { all: true }).then(() => console.log("done"))`);
    await runGuarded(`require("node:net").connect({ host: "localhost", port: 4711 }).on("error", () => console.log("done"))`);
    const blocked = await runGuarded(`fetch("http://93.184.216.34/x").catch((error) => console.log(error.cause ? error.cause.message : error.message))`);
    expect(blocked.stdout).toContain("connection blocked by the test guard: 93.184.216.34");
    expect(readLog().map((entry) => [entry.kind, entry.host])).toEqual([
      ["connect", "127.0.0.1"],
      ["lookup", "127.0.0.1"],
      ["connect", "localhost"],
      ["lookup", "localhost"],
      ["connect", "93.184.216.34"],
    ]);
  });

  it("a full round of the seven local tools makes no connection and resolves no name", async () => {
    rmSync(logFile, { force: true });
    const env: Env = { X_LIT_PDF_ROOT: work.pdfRoot, X_LIT_CACHE_DIR: work.cacheDir, X_LIT_PYTHON: work.env.X_LIT_PYTHON, NODE_OPTIONS: preload, X_LIT_TEST_NET_LOG: logFile };
    const wire = await Wire.start(env);
    try {
      expect(await namesOf(wire)).toEqual(TOOLS);
      expect(mirror(await wire.call("refresh_index", {})).unique_papers).toBe(5);
      const list = mirror(await wire.call("list_papers", {}));
      const paperId: string = list.papers.find((p: any) => p.file_name === "中文 样例 论文.pdf").paper_id;
      expect(mirror(await wire.call("search_papers", { query: "马氏距离" })).total_hit_pages).toBeGreaterThan(0);
      expect(mirror(await wire.call("get_paper_structure", { paper_id: paperId })).page_count).toBe(4);
      expect(mirror(await wire.call("read_paper_pages", { paper_id: paperId, start_page: 1, end_page: 4 })).complete).toBe(true);
      const rendered = expectOk(await wire.call("render_paper_page", { paper_id: paperId, page: 1 }));
      expect(rendered.blocks.some((block) => block.type === "image")).toBe(true);
      expect(mirror(await wire.call("get_paper_references", { paper_id: paperId })).status).toBe("found");
    } finally {
      await wire.close();
    }
    await sleep(300);
    expect(readLog()).toEqual([]);

    // and a server that has the lookup tools switched on but is never asked to look anything up is just as silent
    rmSync(logFile, { force: true });
    const idle = await Wire.start({ ...env, ...discoveryEnv() });
    try {
      expect(await namesOf(idle)).toEqual([...TOOLS, ...LOOKUP].sort());
      expect(mirror(await idle.call("list_papers", {})).total).toBe(5);
    } finally {
      await idle.close();
    }
    await sleep(300);
    expect(readLog()).toEqual([]);
  }, 180_000);
});
