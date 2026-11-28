/**
 * The optional public-discovery tools: four lookup tools and one that downloads an open-access PDF.
 * They are registered only when X_LIT_DISCOVERY is set (the download tool also needs
 * X_LIT_OA_DOWNLOAD_DIR); otherwise the server offers exactly the seven local tools.
 *
 * They reuse the result contract of the local tools: one JSON object as structuredContent and as text,
 * errors as `{"error": code, "message": …}` with `isError: true`. A source that fails is not an error of
 * the tool: its named status is part of the answer, so an agent can tell "no results" from
 * "rate-limited", "timed out" or "not covered".
 *
 * These tools never see the local PDF library.
 */

import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

import type { CountArgs, Discovery, DiscoverArgs, DownloadArgs, ResolveArgs, TraceArgs } from "./aggregate.js";
import type { DiscoveryConfig } from "./config.js";
import type { ContentBlock, ToolResult } from "../tools.js";

type Structured = Record<string, unknown>;
type TextBlock = Extract<ContentBlock, { type: "text" }>;

export interface EncoderLike {
  ok(structured: Structured, bulk?: (structured: Structured) => Structured): ToolResult;
}

export interface DiscoveryToolOptions {
  encoder: EncoderLike;
  /** the error wrapper of the local tools (logs unexpected failures, shapes `{"error", "message"}`) */
  run(fn: () => Promise<ToolResult>): Promise<ToolResult>;
  discovery: Discovery;
  cfg: DiscoveryConfig;
}

export const LOOKUP_TOOLS = ["discover_public_papers", "count_public_papers", "trace_public_citations", "resolve_public_paper"] as const;
export const DOWNLOAD_TOOL = "download_oa_pdf";

const SOURCE = z.enum(["openalex", "crossref", "arxiv"]);
const YEAR = z.number().int().min(1000).max(3000);
const TYPE = z.string().trim().regex(/^[a-z][a-z-]{1,40}$/u, "a lower-case type such as article, preprint, conference-paper");
const MATCH = z.enum(["phrase", "words", "boolean"]);
const SEARCH_IN = z.enum(["default", "title", "fulltext"]);
const SORT = z.enum(["relevance", "cited", "newest"]);
const SOURCES_OUT = z.array(z.looseObject({ source: z.string(), status: z.string() }));
const NOTES = z.array(z.string());
const QUERY_OUT = z.looseObject({});
const STATUS_NOTE =
  "Each source reports its own status (ok, no_results, rate_limited, timeout, network_error, http_error, forbidden, auth_error, invalid_query, not_covered, disabled) and the query exactly as it ran.";

/** A structured result that reports an argument problem (the operations return it instead of throwing). */
function isArgFailure(structured: Structured): structured is Structured & { error: string; message: string } {
  return typeof structured.error === "string" && typeof structured.message === "string";
}

function errorResult(code: string, message: string, details: Structured = {}): ToolResult {
  const text: TextBlock = { type: "text", text: JSON.stringify({ error: code, message, ...details }) };
  return { isError: true, content: [text] };
}

const SOURCES_ARG = z.array(SOURCE).max(3).optional().describe("default: every enabled source");
const VENUE = z.string().trim().min(2).max(200).optional().describe("journal or proceedings name, ISSN, or OpenAlex source id (S…); for the network sources names are matched, so pass an ISSN to be exact");
const TYPES = z.array(TYPE).max(5).optional().describe("OpenAlex type names: article, preprint, conference-paper, book-chapter, review, …");
const MATCH_ARG = MATCH.optional().describe(
  "phrase (default): the words next to each other, in this order (exact wording); words: all the words in any order (for a topic in your own words); boolean: AND / OR / NOT as you write them. Crossref has no phrase matching and always gets the plain words",
);
const SEARCH_IN_ARG = SEARCH_IN.optional().describe("default: title, abstract and keywords; title; fulltext (OpenAlex only)");

/** Registers what is enabled; returns the names that were registered. */
export function registerDiscoveryTools(server: McpServer, opts: DiscoveryToolOptions): string[] {
  const { encoder, run, discovery, cfg } = opts;
  const registered: string[] = [];
  const enabled = cfg.network.join(", ");
  // lookups change nothing on this machine and only send what the caller passes; they do reach outside it
  const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
  // the download tool writes one new file (never overwrites) and reaches outside
  const downloadAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true };
  const scope = "Results and counts are what each database indexes for the query, not the whole literature of a field, and a record is metadata, not the full text.";
  const privacy = "Only the arguments of this call leave the machine; never pass text of unpublished manuscripts.";
  const answer = (structured: Structured, bulk?: (s: Structured) => Structured): ToolResult => {
    if (isArgFailure(structured)) return errorResult(structured.error, structured.message, { sources: structured.sources ?? [] });
    return encoder.ok(structured, bulk);
  };

  // ------------------------------------------------------------ discover_public_papers
  server.registerTool(
    "discover_public_papers",
    {
      title: "Discover public papers",
      description:
        `NETWORK (opt-in; sources: ${enabled}). Find public papers on a topic. ${privacy} ${STATUS_NOTE} Records are joined across sources only by identifiers a source states (same DOI, same arXiv id) and carry kind (preprint / published), date and its precision, DOIs, arXiv ids, declared open-access copies (oa_sources) and resource links the paper itself states (resources; unverified: a GitHub link is not proof of open source); a result that merely looks like another (same title, year, first author) is listed in possible_same_work and stays separate. total is "unknown" when a source states none; notes say which filters a source could not apply. ${scope} Follow \`next_page\` until it is null.`,
      inputSchema: z.object({
        query: z.string().trim().min(1).max(400).optional().describe("topic, phrase or boolean query (omit only when `venue` is given)"),
        sources: SOURCES_ARG,
        match: MATCH_ARG,
        search_in: SEARCH_IN_ARG,
        year_from: YEAR.optional(),
        year_to: YEAR.optional(),
        types: TYPES,
        venue: VENUE,
        oa_only: z.boolean().optional().describe("keep only records with a declared open-access copy"),
        sort: SORT.optional().describe("default relevance: rank 1 of every source, then rank 2, …"),
        limit_per_source: z.number().int().min(1).max(25).optional().describe("default 5"),
        page: z.number().int().min(1).max(200).optional().describe("default 1"),
        with_abstract: z.boolean().optional().describe("default true"),
      }),
      outputSchema: z.looseObject({
        status: z.string(),
        query: QUERY_OUT,
        sources: SOURCES_OUT,
        results: z.array(z.looseObject({ title: z.string() })),
        next_page: z.number().int().nullable(),
        notes: NOTES,
      }),
      annotations,
    },
    async (args) => {
      const input: DiscoverArgs = {
        query: args.query,
        sources: args.sources,
        match: args.match,
        searchIn: args.search_in,
        yearFrom: args.year_from,
        yearTo: args.year_to,
        types: args.types,
        venue: args.venue,
        oaOnly: args.oa_only,
        sort: args.sort,
        limitPerSource: args.limit_per_source,
        page: args.page,
        withAbstract: args.with_abstract,
      };
      return run(async () => {
        const structured = await discovery.discover(input);
        // in `meta` content mode the text copy carries everything but the abstracts (they stay in structuredContent)
        return answer(structured, (s) => ({ ...s, results: (s.results as Structured[]).map(({ abstract: _abstract, ...rest }) => rest) }));
      });
    },
  );
  registered.push("discover_public_papers");

  // ------------------------------------------------------------ count_public_papers
  server.registerTool(
    "count_public_papers",
    {
      title: "Count public papers",
      description:
        `NETWORK (opt-in; sources: ${enabled}). Records per year and in total for one query, reported separately per source with the query exactly as run, the coverage of the database, the counting method and the limitations. ${privacy} These are indexing counts, NOT the true number of publications in a field, and they are never summed across sources. Crossref text-query counts are approximate (a loose upper bound); give a journal ISSN without a query for exact journal counts.`,
      inputSchema: z.object({
        query: z.string().trim().min(1).max(400).optional().describe("omit only when `venue` is given"),
        sources: SOURCES_ARG,
        match: MATCH_ARG,
        search_in: SEARCH_IN_ARG,
        year_from: YEAR.optional().describe("default: ten years back from year_to"),
        year_to: YEAR.optional().describe("default: the current year"),
        types: TYPES,
        venue: VENUE,
        oa_only: z.boolean().optional(),
      }),
      outputSchema: z.looseObject({
        status: z.string(),
        query: QUERY_OUT,
        sources: SOURCES_OUT,
        limitations: NOTES,
      }),
      annotations,
    },
    async (args) => {
      const input: CountArgs = {
        query: args.query,
        sources: args.sources,
        match: args.match,
        searchIn: args.search_in,
        yearFrom: args.year_from,
        yearTo: args.year_to,
        types: args.types,
        venue: args.venue,
        oaOnly: args.oa_only,
      };
      return run(async () => answer(await discovery.count(input)));
    },
  );
  registered.push("count_public_papers");

  // ------------------------------------------------------------ trace_public_citations
  server.registerTool(
    "trace_public_citations",
    {
      title: "Trace public citations",
      description:
        `NETWORK (opt-in; sources: ${enabled}). References of one paper (direction references: the works it cites) or the works that cite it (direction citing), from OpenAlex; Crossref adds the reference lines the publisher deposited and a citation count (it does not list citing works). Only the identifier leaves the machine. ${STATUS_NOTE} Links come from the databases' matching and can be incomplete: the result also says how many printed reference lines were not linked.`,
      inputSchema: z.object({
        id: z.string().trim().min(3).max(500).describe("DOI (10.…), arXiv id (1602.00763 or arXiv:1602.00763v2) or OpenAlex id (W…), also as URL"),
        direction: z.enum(["references", "citing"]),
        sources: z.array(z.enum(["openalex", "crossref"])).max(2).optional().describe("default: both"),
        page: z.number().int().min(1).max(200).optional().describe("default 1"),
        per_page: z.number().int().min(1).max(50).optional().describe("default 25"),
        sort: z.enum(["cited", "newest"]).optional().describe("citing works only; default cited"),
        include_unmatched: z.boolean().optional().describe("add up to 100 unlinked reference lines as printed (references only)"),
      }),
      outputSchema: z.looseObject({
        status: z.string(),
        direction: z.string(),
        sources: SOURCES_OUT,
        notes: NOTES,
      }),
      annotations,
    },
    async (args) => {
      const input: TraceArgs = {
        id: args.id,
        direction: args.direction,
        sources: args.sources,
        page: args.page,
        perPage: args.per_page,
        sort: args.sort,
        includeUnmatched: args.include_unmatched,
      };
      return run(async () => answer(await discovery.trace(input)));
    },
  );
  registered.push("trace_public_citations");

  // ------------------------------------------------------------ resolve_public_paper
  server.registerTool(
    "resolve_public_paper",
    {
      title: "Resolve public paper",
      description: `NETWORK (opt-in; sources: ${enabled}). One paper by DOI, arXiv id (every version is listed with its date) or OpenAlex id, or the closest title matches; joins what the sources hold about it and lists every identifier and version (preprint DOI, published DOI). ${privacy} Use it to de-duplicate a bibliography or to move from a preprint to its published version. Records are joined only when a source states the link (same DOI, same arXiv id); a result that merely looks like another is listed in possible_same_work and stays separate. A title lookup is reported as a lookup with match.title_exact, never as an identification. ${STATUS_NOTE}`,
      inputSchema: z.object({
        id: z.string().trim().min(3).max(500).optional().describe("DOI, arXiv id or OpenAlex id (also as URL); omit when giving a title"),
        title: z.string().trim().min(4).max(500).optional().describe("find the paper by title when no identifier is known"),
        sources: SOURCES_ARG,
      }),
      outputSchema: z.looseObject({
        status: z.string(),
        matches: z.array(
          z.looseObject({
            match: z.looseObject({}),
            record: z.looseObject({ title: z.string() }),
          }),
        ),
        sources: SOURCES_OUT,
        notes: NOTES,
      }),
      annotations,
    },
    async (args) => {
      const input: ResolveArgs = { id: args.id, title: args.title, sources: args.sources };
      return run(async () => answer(await discovery.resolve(input)));
    },
  );
  registered.push("resolve_public_paper");

  // ------------------------------------------------------------ download_oa_pdf
  if (cfg.downloadDir !== null) {
    server.registerTool(
      DOWNLOAD_TOOL,
      {
        title: "Download open-access PDF",
        description:
          "NETWORK + WRITES ONE FILE (opt-in). Download one paper's PDF from a copy that a source declares open access (arXiv, a repository, or a publisher copy under an open licence) into the configured download directory and report full_text.state: verified_pdf = saved and checked to be a complete PDF (SHA-256, source URL, licence as declared or unknown, time; the same facts are written next to it as <file>.source.json); indexed = the download folder is inside X_LIT_PDF_ROOT, the paper was parsed and the local tools can read it now; otherwise move the file into the PDF folder yourself and call refresh_index. Only the identifier leaves the machine. Nothing is taken from a site that does not declare the paper open or that refuses: no_open_access means the sources declare no open copy, no_direct_pdf means the copy has no direct PDF address (fetch it in a browser), forbidden means the site refuses non-browser clients and is not circumvented. Never overwrites a file. One paper per call, at least three seconds apart.",
        inputSchema: z.object({
          id: z.string().trim().min(3).max(500).describe("DOI, arXiv id or OpenAlex id of the paper (also as URL)"),
          sources: SOURCES_ARG,
          prefer_host: z.string().trim().min(3).max(100).optional().describe("try the open-access copy on a host whose name contains this text first, e.g. arxiv.org"),
        }),
        outputSchema: z.looseObject({
          status: z.string(),
          id: QUERY_OUT,
          sources: SOURCES_OUT,
          full_text: z.looseObject({ state: z.string() }),
          notes: NOTES,
        }),
        annotations: downloadAnnotations,
      },
      async (args) => {
        const input: DownloadArgs = { id: args.id, sources: args.sources, preferHost: args.prefer_host };
        return run(async () => answer(await discovery.download(input)));
      },
    );
    registered.push(DOWNLOAD_TOOL);
  }

  return registered;
}
