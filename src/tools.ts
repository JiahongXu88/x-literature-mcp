/**
 * The 7 MCP tools. Thin wrappers over Library; no tool summarizes, interprets, or
 * judges papers.
 *
 * Every successful result is ONE JSON object, delivered on two channels:
 *   - `structuredContent`: the object itself (each tool declares an outputSchema)
 *   - `content` text: the same object serialized as one text block (the
 *     spec-recommended fallback for hosts that drop structuredContent)
 * For the bulk-text tools (`read_paper_pages`, `get_paper_references`) the text copy
 * can be reduced to metadata with X_LIT_CONTENT_MODE=meta, for hosts that forward
 * both channels to the model. Errors stay text-only — `{"error": code, "message": …}`
 * with `isError: true` — exactly as before 0.3.0.
 */

import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

import {
  EXTRACT_VERSION,
  Library,
  MIN_PROTOCOL_FOR_STRUCTURED,
  ToolError,
  pageTextVersion,
  textVersionOf,
  type ContentMode,
  type Extraction,
  type PageRecord,
  type Paper,
  type Snapshot,
  type View,
} from "./library.js";
import { log } from "./log.js";
import { buildOutline, resolveSection, type OutlineEntry } from "./outline.js";
import { extractIdentifiers } from "./identifiers.js";
import { renderHint } from "./hints.js";
import {
  MAX_QUERY_CHARS,
  SEARCH_MODES,
  compareCandidates,
  normalizePages,
  normalizeText,
  parseGroups,
  searchDocument,
  termStats,
  type NormalizedPage,
  type PaperHit,
  type PageHit,
  type RankedCandidate,
  type SearchMode,
  type TermEvidence,
  type TermGroup,
} from "./search.js";
import { ReceiptLog, ensureReceiptDir } from "./receipts.js";
import { loadLinks, relatedPapers, type RelatedPaper } from "./links.js";

const PAPER_ID = z.string().regex(/^p[0-9a-f]{16}$/u, "paper_id is 'p' + 16 hex chars (from list_papers)");
const MAX_PAGES_PER_READ = 10;
const DEFAULT_MAX_CHARS = 12_000;

export type ContentBlock = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
export type ToolResult = { content: ContentBlock[]; isError?: boolean; structuredContent?: Record<string, unknown> };
type Structured = Record<string, unknown>;

function errorResult(error: unknown): ToolResult {
  const code = error instanceof ToolError ? error.code : "error";
  const message = error instanceof Error ? error.message : String(error);
  return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: code, message, ...(error instanceof ToolError ? error.details : {}) }) }] };
}

export async function run(fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (error) {
    if (!(error instanceof ToolError) || error.code === "error") {
      log(`unexpected tool failure: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    }
    return errorResult(error);
  }
}

/** Builds the two-channel result and decides how much the text channel carries. */
export class Encoder {
  private supportsStructured: boolean | undefined;

  constructor(
    private readonly configured: ContentMode,
    private readonly protocolVersion: () => string | undefined,
  ) {}

  private effectiveMode(): ContentMode {
    if (this.configured === "full") return "full";
    if (this.supportsStructured === undefined) {
      let version: string | undefined;
      try {
        version = this.protocolVersion();
      } catch {
        version = undefined;
      }
      this.supportsStructured = typeof version === "string" && version >= MIN_PROTOCOL_FOR_STRUCTURED;
      if (!this.supportsStructured) {
        log(`X_LIT_CONTENT_MODE=meta is not applied: the client negotiated MCP protocol ${version ?? "unknown"} (structuredContent needs ${MIN_PROTOCOL_FOR_STRUCTURED}); content text carries the full JSON`);
      }
    }
    return this.supportsStructured ? "meta" : "full";
  }

  /** `bulk` projects the object without its bulk text; it is used only in `meta` mode. */
  ok(structured: Structured, bulk?: (structured: Structured) => Structured): ToolResult {
    const mode = this.effectiveMode();
    const text = mode === "meta" && bulk !== undefined ? bulk(structured) : structured;
    return { content: [{ type: "text", text: JSON.stringify(text, null, 1) }], structuredContent: structured };
  }

  contentMode(): ContentMode {
    return this.effectiveMode();
  }
}

// ---------------- shared output-schema fragments ----------------

const INT = z.number().int();
const TITLE = z.looseObject({ text: z.string(), method: z.string(), confidence: z.string() }).nullable();
const SOURCE_VERSION = z.looseObject({ sha256: z.string(), extract_version: z.string(), text_sha256_16: z.string() });
const RENDER_HINT = z.looseObject({ reasons: z.array(z.string()), advice: z.string() }).nullable();
const CURSOR = z.looseObject({ start_page: INT, char_offset: INT, version: z.string(), end_page: INT.optional(), stop_at_end: z.boolean().optional(), max_chars: INT.optional(), section_index: INT.optional() }).nullable();
const SCOPE = z.looseObject({
  corpus: z.string(),
  library: z.looseObject({}),
  index: z.looseObject({ generation: INT, stale: z.boolean(), extract_version: z.string() }),
});
const READ_ANNOTATIONS = { readOnlyHint: true, openWorldHint: false } as const;

// ---------------- helpers ----------------

function fileName(path: string): string {
  return path.split("/").pop() ?? path;
}

function needsVisualPages(extraction: Extraction): number[] {
  return extraction.pages.filter((p) => p.flags.some((f) => f !== "two_column_layout")).map((p) => p.page);
}

async function readyExtraction(library: Library, paper: Paper, snapshot: Snapshot): Promise<Extraction> {
  const { extraction } = await library.extraction(paper, snapshot);
  if (extraction.status === "failed") {
    throw new ToolError(extraction.error?.code ?? "extract_failed", `paper ${paper.paperId} could not be parsed: ${extraction.error?.message ?? ""}`, {
      paper_id: paper.paperId,
    });
  }
  return extraction;
}

function scopeOf(view: View): Structured {
  const s = view.snapshot;
  return {
    corpus: "local_pdf_text_layer",
    library: {
      files: s.files.length,
      unique_papers: s.papers.size,
      duplicates: s.files.length - s.papers.size,
      ...(s.fileCapReached ? { file_cap_reached: true } : {}),
      ...(s.unreadableFiles > 0 ? { unreadable_files: s.unreadableFiles } : {}),
      ...(s.unreadableDirs > 0 ? { unreadable_dirs: s.unreadableDirs } : {}),
    },
    index: {
      generation: s.generation,
      scanned_at: new Date(s.scannedAt).toISOString(),
      checked_at: new Date(view.checkedAt).toISOString(),
      stale: view.stale,
      extract_version: EXTRACT_VERSION,
    },
  };
}

/** per-paper index states of the snapshot (meaningful after indexAll ran for its generation) */
function indexStates(library: Library, snapshot: Snapshot): { counts: Structured; errors: Structured[] } {
  const counts: Structured = { ok: 0, partial: 0, failed: 0, error: 0, not_indexed: 0 };
  const errors: Structured[] = [];
  for (const paper of library.listPapers(snapshot)) {
    const state = library.stateOf(paper);
    if (state === undefined) counts.not_indexed = Number(counts.not_indexed) + 1;
    else if (state.status === "ok" || state.status === "partial") counts[state.status] = Number(counts[state.status]) + 1;
    else {
      counts[state.status] = Number(counts[state.status]) + 1;
      errors.push({ paper_id: paper.paperId, code: state.code });
    }
  }
  return { counts, errors };
}

const sourceVersion = (paper: Paper, extraction: Extraction): Structured => ({
  sha256: paper.sha256,
  extract_version: extraction.extractVersion,
  text_sha256_16: textVersionOf(extraction),
});

const relationNote = "declared by the user in X_LIT_LINKS_FILE; not guessed or verified by this server";

// ---------------- search glue ----------------

const searchMemo = new WeakMap<Extraction, { pages: NormalizedPage[]; title: string }>();

function searchDoc(extraction: Extraction): { pages: NormalizedPage[]; title: string } {
  let doc = searchMemo.get(extraction);
  if (doc === undefined) {
    doc = { pages: normalizePages(extraction.pages), title: normalizeText(extraction.title?.text ?? "") };
    searchMemo.set(extraction, doc);
  }
  return doc;
}

interface RankedHit extends RankedCandidate {
  paper: Paper;
}

function termOut(term: TermEvidence, omitSnippet: boolean): Structured {
  return {
    term: term.term,
    normalized: term.normalized,
    matched_as: term.matched_as,
    count: term.count,
    page: term.page,
    char_offset: term.char_offset,
    ...(omitSnippet ? {} : { snippet: term.snippet }),
    ...(term.pages !== undefined ? { pages: term.pages, pages_total: term.pages_total } : {}),
  };
}

function hitOut(entry: RankedHit): Structured {
  const { paper, hit } = entry;
  // the first matched term's first occurrence is the hit-level evidence (as before 0.3.0); it is not repeated in `terms`
  const lead = hit.terms.find((t) => t.count > 0) ?? hit.terms[0];
  const base = {
    paper_id: paper.paperId,
    file_name: fileName(paper.paths[0]!),
    page: hit.page,
    match_count: hit.matchCount,
    char_offset: lead?.char_offset ?? -1,
    snippet: lead?.snippet ?? "",
    reread: { tool: "read_paper_pages", paper_id: paper.paperId, start_page: hit.page },
  };
  if (hit.kind === "page") {
    return { ...base, rank: { distinct_terms: hit.distinctTerms, exact: hit.exact }, terms: hit.terms.filter((t) => t.count > 0).map((t) => termOut(t, t === lead)) };
  }
  return { ...base, rank: { title_match: entry.titleMatch, exact: hit.exact, pages_hit: hit.pagesHit }, terms: hit.terms.map((t) => termOut(t, t === lead)) };
}

export function registerTools(server: McpServer, library: Library): void {
  const encoder = new Encoder(library.config.contentMode, () => server.server.getNegotiatedProtocolVersion?.());
  let receipts: Promise<ReceiptLog> | undefined;
  const receiptLog = (): Promise<ReceiptLog> => {
    if (receipts === undefined) {
      receipts = (async () => {
        const file = library.config.receiptsFile;
        await ensureReceiptDir(file);
        return ReceiptLog.create(file);
      })();
    }
    return receipts;
  };
  const recordRender = async (paper: Paper, page: number, scale: number): Promise<void> => {
    if (library.config.receipts) {
      await (await receiptLog()).record({ tool: "render_paper_page", paper_id: paper.paperId, sha256_prefix: paper.sha256.slice(0, 12), page, scale });
    }
  };

  // ------------------------------------------------------------ read_paper_pages body
  const readPages = async (args: {
    paper_id: string;
    start_page?: number;
    end_page?: number;
    max_chars?: number;
    char_offset?: number;
    cursor?: Record<string, unknown>;
    section?: string;
  }): Promise<ToolResult> => {
    const { cursor, section } = args;
    if (cursor !== undefined && (args.start_page !== undefined || args.end_page !== undefined || args.char_offset !== undefined)) {
      throw new ToolError("invalid_arguments", "pass either `cursor` or start_page / end_page / char_offset, not both");
    }
    if (section !== undefined && (cursor !== undefined || args.start_page !== undefined || args.end_page !== undefined || args.char_offset !== undefined)) {
      throw new ToolError("invalid_arguments", "`section` cannot be combined with cursor / start_page / end_page / char_offset (max_chars is allowed)");
    }
    const located = await library.locate(args.paper_id);
    const { paper, view } = located;
    const snapshot = view.snapshot;
    const ex = await readyExtraction(library, paper, snapshot);
    const version = textVersionOf(ex);
    const cursorVersion = typeof cursor?.version === "string" ? cursor.version : undefined;
    if (cursorVersion !== undefined && cursorVersion !== version) {
      throw new ToolError(
        "source_version_changed",
        `this cursor belongs to text version ${cursorVersion} but the paper now has version ${version}: the PDF or the extractor changed, so character offsets are no longer valid; restart reading with start_page (without cursor)`,
        { cursor_version: cursorVersion, current_version: version },
      );
    }
    const outline = buildOutline(ex);
    const notes: string[] = [];
    let sectionInfo: Structured | null = null;
    // set for a section read and for the continuation of one: the cursor then carries it
    let sectionIndex: number | undefined;
    const describeSection = (entry: OutlineEntry, requested: string, how: string, resumed: boolean): Structured => ({
      requested,
      matched_how: how,
      outline_index: entry.index,
      title: entry.title,
      source: entry.source,
      confidence: entry.confidence,
      page_start: entry.page_start,
      page_end: entry.page_end,
      page_end_basis: entry.page_end_basis,
      ...(resumed ? { resumed: true } : {}),
    });
    let start: number;
    let askedEnd: number;
    // a cursor that belongs to an explicitly requested range (section read, or a range cut by the page
    // cap) finishes with that range instead of walking on through the rest of the document
    let stopAtEnd = cursor?.stop_at_end === true || cursor?.end_page !== undefined;
    if (section !== undefined) {
      const resolution = resolveSection(outline, section);
      if (!resolution.ok) {
        throw new ToolError(
          resolution.code,
          resolution.code === "ambiguous_section"
            ? `"${section}" matches ${resolution.total} sections; use an exact title from candidates, or "<title>@<page>"`
            : `no section named "${section}" in the outline (${resolution.total} sections from ${outline[0]?.source ?? "no structure"}); see candidates or get_paper_structure`,
          { candidates: resolution.candidates, total: resolution.total },
        );
      }
      start = resolution.entry.page_start;
      askedEnd = resolution.entry.page_end;
      stopAtEnd = true;
      sectionIndex = resolution.entry.index;
      sectionInfo = describeSection(resolution.entry, section, resolution.how, false);
    } else if (cursor !== undefined) {
      start = Number(cursor.start_page);
      askedEnd = cursor.end_page === undefined ? start : Number(cursor.end_page);
      // the cursor is version-checked, so the outline entry it names is the one the section read resolved
      if (Number.isInteger(cursor.section_index) && outline[cursor.section_index as number] !== undefined) {
        sectionIndex = cursor.section_index as number;
        sectionInfo = describeSection(outline[sectionIndex]!, outline[sectionIndex]!.title, "cursor", true);
      }
    } else {
      start = args.start_page ?? 1;
      askedEnd = args.end_page ?? start;
    }
    if (start > ex.pageCount || askedEnd > ex.pageCount || askedEnd < start) {
      throw new ToolError("page_out_of_range", `pages ${start}-${askedEnd} invalid; paper has ${ex.pageCount} pages`, { page_count: ex.pageCount });
    }
    if (start > ex.pages.length) {
      throw new ToolError("page_not_extracted", `page ${start} was not extracted (only pages 1-${ex.pages.length} of ${ex.pageCount} are available)`, {
        extracted_pages: ex.pages.length,
        page_count: ex.pageCount,
      });
    }
    const from0 = Number(cursor?.char_offset ?? args.char_offset ?? 0);
    const first = ex.pages[start - 1]!;
    if (from0 > first.text.length || (from0 === first.text.length && first.text.length > 0)) {
      throw new ToolError(
        "invalid_cursor",
        `char_offset ${from0} is at or beyond the end of page ${start} (${first.text.length} characters); the text version may have changed — restart reading at start_page ${start} without char_offset`,
        { page: start, page_chars: first.text.length },
      );
    }
    // the page cap and the extracted pages both limit what one call can return; `next` carries the rest
    let end = askedEnd;
    if (end > ex.pages.length) {
      notes.push(`pages ${ex.pages.length + 1}-${end} were not extracted and cannot be returned`);
      end = ex.pages.length;
    }
    if (end - start + 1 > MAX_PAGES_PER_READ) {
      end = start + MAX_PAGES_PER_READ - 1;
      notes.push(`at most ${MAX_PAGES_PER_READ} pages per call: pages ${start}-${end} are returned here; the rest of the range follows via next`);
    }
    // the budget travels with the cursor: a walk started with small chunks stays in small chunks
    let budget = args.max_chars ?? (typeof cursor?.max_chars === "number" && Number.isInteger(cursor.max_chars) && cursor.max_chars >= 500 && cursor.max_chars <= 60_000 ? cursor.max_chars : DEFAULT_MAX_CHARS);
    const outPages: Structured[] = [];
    const limit = budget; // `budget` is spent inside the loop; cursors carry the limit the caller chose
    const cursorOf = (c: Structured): Structured => ({
      ...c,
      ...(limit !== DEFAULT_MAX_CHARS ? { max_chars: limit } : {}),
      ...(sectionIndex !== undefined ? { section_index: sectionIndex } : {}),
    });
    // `unfinished` = the requested range was cut (budget or page cap): it MUST be followed up.
    // `walkOn` = the requested range is complete; this only points at the next page of the document.
    let unfinished: Structured | null = null;
    let walkOn: Structured | null = null;
    let totalChars = 0;
    for (let n = start; n <= end; n += 1) {
      const page = ex.pages[n - 1]!;
      const from = n === start ? from0 : 0;
      const available = page.text.length - from;
      if (available > 0 && budget <= 0) {
        unfinished = cursorOf({ start_page: n, char_offset: 0, version });
        break;
      }
      const take = Math.min(available, budget);
      const truncated = take < available;
      budget -= take;
      totalChars += take;
      outPages.push({
        page: n,
        chars_returned: take,
        page_chars: page.text.length,
        from_offset: from,
        to_offset: from + take,
        truncated,
        flags: page.flags,
        text_sha256_16: pageTextVersion(page),
        render_hint: renderHint(page),
        text: page.text.slice(from, from + take),
      });
      if (truncated) {
        unfinished = cursorOf({ start_page: n, char_offset: from + take, version });
        break;
      }
    }
    if (unfinished === null) {
      // every page through `end` was returned in full
      if (end < askedEnd && end < ex.pages.length) unfinished = cursorOf({ start_page: end + 1, char_offset: 0, version }); // capped by the page limit: the rest of the range follows
      else if (!stopAtEnd && end < ex.pageCount) walkOn = cursorOf({ start_page: end + 1, char_offset: 0, version }); // range done: the reader may walk on
    }
    if (unfinished !== null) {
      if (askedEnd > Number(unfinished.start_page)) unfinished = { ...unfinished, end_page: askedEnd };
      if (stopAtEnd) unfinished = { ...unfinished, stop_at_end: true };
    }
    const complete = unfinished === null && end >= askedEnd;
    const next = unfinished ?? walkOn;
    if (ex.status === "partial") notes.push(...ex.notes);
    const structured: Structured = {
      paper_id: paper.paperId,
      source_version: sourceVersion(paper, ex),
      page_count: ex.pageCount,
      page_numbering: "1-based physical PDF page index",
      requested: { start_page: start, end_page: end },
      section: sectionInfo,
      pages: outPages,
      returned: { pages: outPages.map((p) => p.page), chars: totalChars },
      truncated: !complete,
      complete,
      next,
      next_note:
        unfinished !== null
          ? "the requested range is not finished: call read_paper_pages again with cursor = next (version-checked), or with start_page / char_offset from next"
          : walkOn !== null
            ? `requested pages complete; next points to page ${String(walkOn.start_page)} if you want to read on (pass cursor = next)`
            : stopAtEnd
              ? "end of requested range"
              : "end of document",
      source: "pdf_text_layer (reading order may differ from the visual layout)",
      content_mode: encoder.contentMode(),
      ...(notes.length > 0 ? { notes } : {}),
      ...(view.stale ? { index_stale: true } : {}),
    };
    if (library.config.receipts) {
      await (
        await receiptLog()
      ).record({
        tool: "read_paper_pages",
        paper_id: paper.paperId,
        sha256_prefix: paper.sha256.slice(0, 12),
        pages: outPages.map((p) => ({ page: Number(p.page), from: Number(p.from_offset), to: Number(p.to_offset), page_chars: Number(p.page_chars) })),
        complete,
      });
    }
    return encoder.ok(structured, (s) => ({ ...s, pages: (s.pages as Structured[]).map(({ text: _text, ...rest }) => rest), text_in: "structuredContent" }));
  };

  // ================================================================== list_papers
  server.registerTool(
    "list_papers",
    {
      title: "List papers",
      description:
        "List PDFs in the configured literature folder (de-duplicated by SHA-256). Returns paper_id, file name, title candidate, page count, parse status, and a `scope` block (library size, index state, index generation). Never returns full text. Indexes not-yet-parsed PDFs on first call.",
      inputSchema: z.object({
        limit: INT.min(1).max(200).optional().describe("default 50"),
        offset: INT.min(0).optional().describe("default 0"),
        query: z.string().max(200).optional().describe("case-insensitive substring filter on file name / title candidate"),
      }),
      outputSchema: z.looseObject({
        total: INT,
        offset: INT,
        returned: INT,
        next_offset: INT.nullable(),
        papers: z.array(
          z.looseObject({
            paper_id: PAPER_ID,
            file_name: z.string(),
            path: z.string(),
            title_candidate: TITLE,
            page_count: INT.nullable(),
            sha256_prefix: z.string(),
            parse_status: z.enum(["ok", "partial", "failed", "not_indexed"]),
            references_found: INT.nullable(),
            pages_needing_visual_review: z.array(INT),
            duplicate_paths: z.array(z.string()),
          }),
        ),
        scope: SCOPE,
      }),
      annotations: READ_ANNOTATIONS,
    },
    async ({ limit, offset, query }) =>
      run(async () => {
        const view = await library.view();
        const snapshot = view.snapshot;
        const index = await library.indexAll(snapshot, false);
        const q = query?.trim().toLowerCase() ?? "";
        const matches: Paper[] = [];
        for (const paper of library.listPapers(snapshot)) {
          if (q === "") {
            matches.push(paper);
            continue;
          }
          const ex = await library.cachedExtraction(paper);
          if (fileName(paper.paths[0]!).toLowerCase().includes(q) || (ex?.title?.text.toLowerCase().includes(q) ?? false)) matches.push(paper);
        }
        const start = offset ?? 0;
        const size = limit ?? 50;
        const page = matches.slice(start, start + size);
        const papers: Structured[] = [];
        for (const paper of page) {
          const ex = await library.cachedExtraction(paper);
          const state = library.stateOf(paper);
          papers.push({
            paper_id: paper.paperId,
            file_name: fileName(paper.paths[0]!),
            path: paper.paths[0]!,
            title_candidate: ex?.title ?? null,
            page_count: ex?.pageCount ?? null,
            sha256_prefix: paper.sha256.slice(0, 12),
            parse_status: state === undefined || state.status === "error" ? "not_indexed" : state.status,
            references_found: ex?.references.entries.length ?? null,
            pages_needing_visual_review: ex !== undefined ? needsVisualPages(ex) : [],
            duplicate_paths: paper.paths.slice(1),
          });
        }
        const states = indexStates(library, snapshot);
        const scope = scopeOf(view);
        const structured: Structured = {
          total: matches.length,
          offset: start,
          returned: page.length,
          next_offset: start + size < matches.length ? start + size : null,
          papers,
          scope: {
            ...scope,
            library: { ...(scope.library as Structured), ...states.counts },
            ...(index.errors.length > 0 ? { index_errors: index.errors } : {}),
            note: "parse_status not_indexed means the text of that PDF is not available to search/read right now (see index_errors); 0 search hits never mean that a topic is absent from the literature",
          },
        };
        return encoder.ok(structured);
      }),
  );

  // ========================================================= get_paper_structure
  server.registerTool(
    "get_paper_structure",
    {
      title: "Get paper structure",
      description:
        "Page count, the section `outline` (native PDF bookmarks, else headings inferred from fonts — each entry says which and how sure it is, and that page_end is only an upper bound), legacy `bookmarks`/`sections`, per-page text coverage and quality flags, References location, and the `source_version` that read cursors are bound to. Inferred items are marked and may be wrong. parse_status=partial (see notes) when pages have no or little text, the text is garbled, or the PDF file was damaged and repaired (pdf_repaired).",
      inputSchema: z.object({ paper_id: PAPER_ID }),
      outputSchema: z.looseObject({
        paper_id: PAPER_ID,
        file_name: z.string(),
        page_count: INT,
        parse_status: z.enum(["ok", "partial"]),
        title_candidate: TITLE,
        bookmarks: z.array(z.looseObject({ level: INT, title: z.string(), page: INT, source: z.string() })),
        sections: z.array(z.looseObject({})),
        references: z.looseObject({ status: z.string(), entries: INT }),
        pages: z.array(z.looseObject({ page: INT, chars: INT, images: INT, flags: z.array(z.string()) })),
        pages_needing_visual_review: z.array(INT),
        reading_order_warning: z.string().nullable(),
        notes: z.array(z.string()),
        extraction: z.looseObject({ method: z.string(), version: z.string() }),
        source_version: SOURCE_VERSION,
        outline: z.array(
          z.looseObject({
            index: INT,
            title: z.string(),
            level: INT.nullable(),
            page_start: INT,
            page_end: INT,
            page_end_basis: z.string(),
            source: z.string(),
            confidence: z.string(),
          }),
        ),
      }),
      annotations: READ_ANNOTATIONS,
    },
    async ({ paper_id }) =>
      run(async () => {
        const { paper, view } = await library.locate(paper_id);
        const snapshot = view.snapshot;
        const ex = await readyExtraction(library, paper, snapshot);
        const inferred = ex.headings.map((h, i, all) => ({
          text: h.text,
          page_start: h.page,
          page_end_estimate: all[i + 1]?.page ?? ex.pageCount,
          source: "inferred_heading",
          signal: h.signal,
          confidence: "low",
        }));
        const structured: Structured = {
          paper_id,
          file_name: fileName(paper.paths[0]!),
          page_count: ex.pageCount,
          parse_status: ex.status,
          title_candidate: ex.title ?? null,
          bookmarks: ex.toc.map(([level, title, page]) => ({ level, title, page, source: "pdf_bookmark" })),
          sections: ex.toc.length >= 2 ? [] : inferred,
          sections_note:
            ex.toc.length >= 2
              ? "native PDF bookmarks present; see bookmarks"
              : "no native bookmarks; sections inferred from font/numbering heuristics (extraction_method=inferred_heading). Verify page ranges with read_paper_pages.",
          references: { status: ex.references.status, heading: ex.references.heading ?? null, entries: ex.references.entries.length, style: ex.references.style },
          pages: ex.pages.map((p) => ({ page: p.page, chars: p.chars, images: p.imageCount, flags: p.flags })),
          pages_needing_visual_review: needsVisualPages(ex),
          reading_order_warning: ex.pages.some((p) => p.flags.includes("two_column_layout"))
            ? "two-column layout detected on some pages: text follows PDF block order; check formulas/tables/ordering with render_paper_page"
            : null,
          notes: ex.notes,
          extraction: { method: "pymupdf_text_layer", version: ex.extractVersion, pymupdf: ex.pymupdfVersion ?? null },
          source_version: sourceVersion(paper, ex),
          outline: buildOutline(ex),
          ...(ex.repaired === true ? { pdf_repaired: true } : {}),
          ...(view.stale ? { index_stale: true } : {}),
        };
        if (library.config.linksFile !== undefined) {
          const { state, links } = await loadLinks(library.config.linksFile);
          const related: Structured =
            state.status === "error"
              ? { status: "error", message: state.message }
              : state.status === "ok"
              ? { status: "ok", papers: relatedPapers(links, paper, (id) => snapshot.papers.get(id)), warnings: state.warnings }
              : { status: "disabled" };
          structured.related = { note: relationNote, ...related };
        }
        if (library.config.receipts) {
          structured.read_coverage = await (await receiptLog()).coverage(paper.paperId, ex.pages.filter((p) => p.chars > 0).map((p) => p.page));
        }
        return encoder.ok(structured);
      }),
  );

  // ============================================================ read_paper_pages
  server.registerTool(
    "read_paper_pages",
    {
      title: "Read paper pages",
      description: `Text of a page range (1-based physical PDF pages, at most ${MAX_PAGES_PER_READ} pages per call) or of one section, each page kept separate with its real page number. ONE JSON object: per page chars_returned / page_chars / from_offset / to_offset / truncated / flags / render_hint / text_sha256_16 / text, plus next (exact continuation point, null when nothing follows), source_version and complete. complete=false means the requested range was cut (by max_chars or the page cap) and MUST be continued: follow next until it is null; pass cursor = next for a version-checked continuation that cannot skip or repeat text. max_chars bounds the returned page text only (default ${DEFAULT_MAX_CHARS}) and travels with the cursor. PDF text layer only: check formulas, tables, two-column order and pages with a render_hint via render_paper_page.`,
      inputSchema: z.object({
        paper_id: PAPER_ID,
        start_page: INT.min(1).optional().describe("first page (1-based); default 1 when `section` is given"),
        end_page: INT.min(1).optional().describe("last page, inclusive; default = start_page"),
        max_chars: INT.min(500).max(60_000).optional().describe(`default ${DEFAULT_MAX_CHARS}; bounds the sum of page text characters returned`),
        char_offset: INT.min(0).optional().describe("skip this many characters of start_page (continuation)"),
        cursor: z
          .looseObject({
            start_page: INT.min(1),
            char_offset: INT.min(0).optional(),
            end_page: INT.min(1).optional(),
            stop_at_end: z.boolean().optional(),
            max_chars: INT.min(500).max(60_000).optional(),
            section_index: INT.min(0).optional(),
            version: z.string().optional(),
          })
          .optional()
          .describe("the `next` object of a previous read: version-checked continuation that resumes exactly where the last call stopped (keeps its max_chars unless max_chars is passed again; cannot be combined with start_page / end_page / char_offset)"),
        section: z.string().min(1).max(200).optional().describe('read one section of get_paper_structure.outline by title, e.g. "3 实验", "Introduction", "Results@7" (start page of repeated titles)'),
      }),
      outputSchema: z.looseObject({
        paper_id: PAPER_ID,
        source_version: SOURCE_VERSION,
        page_count: INT,
        page_numbering: z.string(),
        requested: z.looseObject({ start_page: INT, end_page: INT }),
        section: z.looseObject({}).nullable(),
        pages: z.array(
          z.looseObject({
            page: INT,
            chars_returned: INT,
            page_chars: INT,
            from_offset: INT,
            to_offset: INT,
            truncated: z.boolean(),
            flags: z.array(z.string()),
            text_sha256_16: z.string(),
            render_hint: RENDER_HINT,
            text: z.string(),
          }),
        ),
        returned: z.looseObject({ pages: z.array(INT), chars: INT }),
        truncated: z.boolean(),
        complete: z.boolean(),
        next: CURSOR,
        next_note: z.string(),
      }),
      annotations: READ_ANNOTATIONS,
    },
    async ({ paper_id, start_page, end_page, max_chars, char_offset, cursor, section }) => run(() => readPages({ paper_id, start_page, end_page, max_chars, char_offset, cursor, section })),
  );

  // ========================================================== render_paper_page
  server.registerTool(
    "render_paper_page",
    {
      title: "Render paper page",
      description:
        "Render ONE page as a PNG image (for checking formulas, tables, figures, two-column reading order). scale 0.5–3 (default 1.5); longest edge capped at 2400 px. The JSON part carries source_sha256 (the exact PDF version rendered), page flags and a render_hint. The image is the source of truth where the text layer is garbled or reordered.",
      inputSchema: z.object({
        paper_id: PAPER_ID,
        page: INT.min(1),
        scale: z.number().min(0.5).max(3).optional(),
      }),
      outputSchema: z.looseObject({
        paper_id: PAPER_ID,
        page: INT,
        page_count: INT,
        width: INT,
        height: INT,
        scale: z.number(),
        source_sha256: z.string(),
        page_flags: z.array(z.string()).nullable(),
        render_hint: RENDER_HINT,
      }),
      annotations: READ_ANNOTATIONS,
    },
    async ({ paper_id, page, scale }) =>
      run(async () => {
        const { paper, view } = await library.locate(paper_id);
        const snapshot = view.snapshot;
        const rendered = await library.render(paper, snapshot, page, scale ?? 1.5);
        let pageFlags: string[] | null = null;
        let hint: ReturnType<typeof renderHint> | null = null;
        const cached = await library.cachedExtraction(paper);
        const record = cached !== undefined && cached.status !== "failed" ? cached.pages[page - 1] : undefined;
        if (record !== undefined) {
          pageFlags = record.flags;
          hint = renderHint(record);
        }
        const structured: Structured = {
          paper_id,
          page: rendered.page,
          page_count: rendered.pageCount,
          width: rendered.width,
          height: rendered.height,
          scale: rendered.scale,
          source_sha256: paper.sha256,
          page_flags: pageFlags,
          render_hint: hint,
          ...(cached?.repaired === true ? { pdf_repaired: true } : {}),
          note: "the image shows the page as printed; it is the reference where the text layer is garbled or reordered",
          ...(view.stale ? { index_stale: true } : {}),
        };
        await recordRender(paper, rendered.page, rendered.scale);
        return { content: [{ type: "image", data: rendered.data, mimeType: rendered.mimeType }, { type: "text", text: JSON.stringify(structured, null, 1) }], structuredContent: structured };
      }),
  );

  // ======================================================== get_paper_references
  server.registerTool(
    "get_paper_references",
    {
      title: "Get paper references",
      description:
        "Reference-list entries as printed (raw_text) with PDF page numbers, plus candidate fields (number/authors/year/title/venue/DOI/arXiv) parsed by deterministic rules, and `ids` (normalized DOI / arXiv id with version and resolver URL, only when the printed text contains one). Fields are unverified candidates (fields.year only when quality.year=verified_by_pattern; otherwise see candidates/issues); text left out as another article's (continuation-marker evidence) is listed in 'excluded' with its page. A citation says nothing about inheritance or experimental comparison.",
      inputSchema: z.object({
        paper_id: PAPER_ID,
        offset: INT.min(0).optional(),
        limit: INT.min(1).max(200).optional().describe("default 50"),
      }),
      outputSchema: z.looseObject({
        paper_id: PAPER_ID,
        status: z.enum(["found", "not_found"]),
        style: z.string(),
        heading: z.looseObject({ page: INT, text: z.string() }).nullable(),
        total: INT,
        offset: INT,
        next_offset: INT.nullable(),
        returned: INT,
        truncated: z.boolean(),
        issues: z.array(z.string()),
        excluded: z.array(z.looseObject({ page: INT, reason: z.string() })),
        extraction_method: z.string(),
        entries: z.array(
          z.looseObject({
            index: INT,
            raw_text: z.string(),
            page_start: INT,
            page_end: INT,
            fields: z.looseObject({}),
            issues: z.array(z.string()),
            quality: z.looseObject({ year: z.string() }),
            ids: z.looseObject({}).optional(),
          }),
        ),
        source_version: SOURCE_VERSION,
      }),
      annotations: READ_ANNOTATIONS,
    },
    async ({ paper_id, offset, limit }) =>
      run(async () => {
        const { paper, view } = await library.locate(paper_id);
        const snapshot = view.snapshot;
        const ex = await readyExtraction(library, paper, snapshot);
        const refs = ex.references;
        const start = offset ?? 0;
        const size = limit ?? 50;
        const entries = refs.entries.slice(start, start + size).map((entry): Structured => {
          const ids = extractIdentifiers(entry.raw_text);
          return { ...entry, ...(Object.keys(ids).length > 0 ? { ids } : {}) };
        });
        const nextOffset = start + size < refs.entries.length ? start + size : null;
        const structured: Structured = {
          paper_id,
          status: refs.status,
          style: refs.style,
          heading: refs.heading ?? null,
          total: refs.entries.length,
          offset: start,
          next_offset: nextOffset,
          returned: entries.length,
          truncated: nextOffset !== null,
          issues: refs.issues,
          excluded: refs.excluded ?? [],
          extraction_method: `rule-based (${refs.version}); fields are candidates, not verified bibliographic facts`,
          entries,
          source_version: sourceVersion(paper, ex),
          content_mode: encoder.contentMode(),
          ...(view.stale ? { index_stale: true } : {}),
        };
        return encoder.ok(structured, (s) => ({
          ...s,
          entries: (s.entries as Structured[]).map(({ raw_text: _raw, ...rest }) => rest),
          raw_text_in: "structuredContent",
        }));
      }),
  );

  // ================================================================ search_papers
  server.registerTool(
    "search_papers",
    {
      title: "Search papers",
      description: `Keyword search over the text of the LOCAL, indexed PDFs (no network, no semantic search). Matching ignores case, whitespace, hyphens and full/half-width form; snippets and char_offset come from the original page text. mode: page_and (default; every term on the same page), phrase (whole query contiguous on a page), or (any term; more distinct terms rank first), doc_and (every term somewhere in the paper). Returns per-term evidence, a scope block (library size, index state, index generation, limit, truncated) and reread hints; re-read hits with read_paper_pages. 0 hits only means no indexed local page matched in this mode — never that the literature lacks the topic; term_stats then shows which term was rare. Query ≤ ${MAX_QUERY_CHARS} chars, ≤ 10 terms. \`expand\` adds caller-supplied alternatives (shown in the result; such hits are exact=false).`,
      inputSchema: z.object({
        query: z.string().min(1).max(MAX_QUERY_CHARS),
        paper_ids: z.array(PAPER_ID).max(200).optional(),
        limit: INT.min(1).max(100).optional().describe("default 20"),
        mode: z.enum(SEARCH_MODES).optional().describe("default page_and"),
        expand: z
          .record(z.string(), z.array(z.string().min(1)).min(1).max(10))
          .optional()
          .describe('explicit alternatives per query term, e.g. {"occlusion": ["遮挡", "occluded"]}; never applied automatically'),
      }),
      outputSchema: z.looseObject({
        query: z.string(),
        terms: z.array(z.string()),
        mode: z.enum(SEARCH_MODES),
        hit_unit: z.enum(["page", "paper"]),
        papers_searched: INT,
        papers_unavailable: z.array(z.string()),
        total_hit_pages: INT,
        returned: INT,
        truncated: z.boolean(),
        status: z.enum(["ok", "no_hits"]),
        hits: z.array(
          z.looseObject({
            paper_id: PAPER_ID,
            file_name: z.string(),
            page: INT,
            match_count: INT,
            char_offset: INT,
            snippet: z.string(),
            reread: z.looseObject({ tool: z.string(), paper_id: PAPER_ID, start_page: INT }),
            rank: z.looseObject({ exact: z.boolean() }),
            terms: z.array(
              z.looseObject({ term: z.string(), normalized: z.string(), matched_as: z.array(z.string()), count: INT, page: INT, char_offset: INT, snippet: z.string().optional() }),
            ),
          }),
        ),
        scope: SCOPE,
      }),
      annotations: READ_ANNOTATIONS,
    },
    async ({ query, paper_ids, limit, mode, expand }) =>
      run(async () => {
        const searchMode: SearchMode = mode ?? "page_and";
        let groups: TermGroup[];
        try {
          groups = parseGroups(query, searchMode, expand);
        } catch (error) {
          throw new ToolError("invalid_query", error instanceof Error ? error.message : String(error));
        }
        let view = await library.view();
        let targets: Paper[] | undefined;
        const lookup = (): Paper[] | undefined => {
          if (paper_ids === undefined) return library.listPapers(view.snapshot);
          const found = [...new Set(paper_ids)].map((id) => view.snapshot.papers.get(id));
          return found.every((p) => p !== undefined) ? (found as Paper[]) : undefined;
        };
        targets = lookup();
        if (targets === undefined) {
          view = await library.view({ force: true });
          targets = lookup();
        }
        if (targets === undefined) {
          const missing = [...new Set(paper_ids ?? [])].find((id) => !view.snapshot.papers.has(id));
          throw new ToolError("unknown_paper_id", `unknown paper_id ${missing} in paper_ids; call list_papers`, { paper_id: missing });
        }
        const snapshot = view.snapshot;
        await library.indexAll(snapshot, false);
        const unavailable: Structured[] = [];
        const raw: RankedHit[] = [];
        const docs: NormalizedPage[][] = [];
        let pagesSearched = 0;
        let charsSearched = 0;
        for (const paper of targets) {
          let ex: Extraction;
          try {
            ex = (await library.extraction(paper, snapshot)).extraction;
          } catch (error) {
            unavailable.push({ paper_id: paper.paperId, code: error instanceof ToolError ? error.code : "error" });
            continue;
          }
          if (ex.status === "failed") {
            unavailable.push({ paper_id: paper.paperId, code: ex.error?.code ?? "failed" });
            continue;
          }
          const doc = searchDoc(ex);
          docs.push(doc.pages);
          pagesSearched += doc.pages.length;
          charsSearched += doc.pages.reduce((n, p) => n + p.text.length, 0);
          const titleMatch = groups.some((group) => [group.normalized, ...group.alternatives].some((form) => doc.title.includes(form)));
          for (const hit of searchDocument(doc.pages, groups, searchMode)) {
            raw.push({ paper, order: snapshot.order.indexOf(paper.paperId), hit, titleMatch });
          }
        }
        raw.sort((a, b) => compareCandidates(searchMode, a, b));
        const size = limit ?? 20;
        const pageHits = raw.slice(0, size).map(hitOut);
        const states = indexStates(library, snapshot);
        const scope = scopeOf(view);
        const structured: Structured = {
          query,
          terms: groups.map((g) => g.normalized),
          mode: searchMode,
          hit_unit: searchMode === "doc_and" ? "paper" : "page",
          ...(groups.some((g) => g.alternatives.length > 0) ? { expanded_terms: groups.filter((g) => g.alternatives.length > 0).map((g) => ({ term: g.term, alternatives: g.alternatives })) } : {}),
          papers_searched: targets.length - unavailable.length,
          papers_unavailable: unavailable.map((u) => u.paper_id),
          ...(unavailable.length > 0 ? { papers_unavailable_detail: unavailable } : {}),
          total_hit_pages: raw.length,
          returned: pageHits.length,
          truncated: raw.length > pageHits.length,
          status: raw.length === 0 ? "no_hits" : "ok",
          ...(raw.length === 0
            ? {
                note: `no indexed local ${searchMode === "doc_and" ? "paper" : "page"} matched in mode '${searchMode}'. This says nothing about the literature at large: 0 hits = not present in the local indexed text under this mode. Try mode=doc_and (terms anywhere in one paper), mode=or, mode=phrase, fewer terms, or caller-supplied synonyms via expand.`,
                term_stats: termStats(docs, groups),
              }
            : {}),
          ...(raw.length > pageHits.length ? { more_note: `${raw.length - pageHits.length} hits not shown; raise limit (max 100), narrow with paper_ids, or add terms` } : {}),
          hits: pageHits,
          scope: {
            ...scope,
            library: { ...(scope.library as Structured), ...states.counts },
            searched: { papers: targets.length - unavailable.length, pages: pagesSearched, chars: charsSearched, paper_ids_filter: paper_ids !== undefined },
            limit: size,
            total_hits: raw.length,
          },
        };
        return encoder.ok(structured);
      }),
  );

  // ================================================================ refresh_index
  server.registerTool(
    "refresh_index",
    {
      title: "Refresh index",
      description:
        "Rescan the PDF folder and (re)build the local derived cache. Never modifies PDFs. force=true re-parses every paper; rehash=true re-reads every file to verify its content hash (otherwise unchanged size/mtime is trusted); by default only new/changed files are parsed. One failing file does not stop the others; status=partial names them. If the folder cannot be scanned the call fails and the previous index stays in service.",
      inputSchema: z.object({ force: z.boolean().optional(), rehash: z.boolean().optional() }),
      outputSchema: z.looseObject({
        status: z.enum(["ok", "partial"]),
        files_found: INT,
        unique_papers: INT,
        duplicate_files: INT,
        parsed_now: INT,
        reused_from_cache: INT,
        partial: INT,
        failed: z.array(z.looseObject({ paper_id: PAPER_ID, code: z.string() })),
        elapsed_ms: INT,
        scope: SCOPE,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ force, rehash }) =>
      run(async () => {
        const started = Date.now();
        // A failed rescan does not throw while an earlier snapshot exists (the other tools keep using it),
        // so the stale flag is the failure signal here: refresh_index must never report success for a
        // scan that did not happen.
        const refreshFailed = (code: string, message: string): ToolError => {
          const kept = library.retained();
          return new ToolError(
            code,
            kept === undefined
              ? `refresh failed and no previous index exists: ${message}`
              : `refresh failed: ${message}. The previous index (generation ${kept.generation}, ${kept.papers} papers, scanned ${kept.scannedAt}) is still served by the other tools (flagged index_stale) until a rescan succeeds.`,
            { retained_index: kept ?? null },
          );
        };
        let view: View;
        try {
          view = await library.view({ force: true, rehash: rehash === true });
        } catch (error) {
          throw refreshFailed(error instanceof ToolError ? error.code : "error", error instanceof Error ? error.message : String(error));
        }
        if (view.stale) throw refreshFailed(view.staleReason ?? "rescan_failed", view.staleMessage ?? "the PDF folder could not be scanned");
        const snapshot = view.snapshot;
        const scan = Library.scanSummary(snapshot);
        const result = await library.indexAll(snapshot, force === true);
        const states = indexStates(library, snapshot);
        const structured: Structured = {
          status: result.failed.length === 0 && result.errors.length === 0 ? "ok" : "partial",
          pdf_root: library.config.pdfRoot,
          cache_dir: library.config.cacheDir,
          files_found: scan.files,
          unique_papers: scan.unique,
          duplicate_files: scan.duplicates,
          parsed_now: result.extracted,
          reused_from_cache: result.cached,
          partial: result.partial,
          failed: result.failed,
          elapsed_ms: Date.now() - started,
          ...(result.errors.length > 0 ? { index_errors: result.errors } : {}),
          cache: { write_errors: library.cacheHealth.writeErrors, last_error: library.cacheHealth.lastError ?? null },
          scope: { ...scopeOf(view), library: { ...(scopeOf(view).library as Structured), ...states.counts } },
        };
        return encoder.ok(structured);
      }),
  );
}

export { MAX_PAGES_PER_READ, DEFAULT_MAX_CHARS };
