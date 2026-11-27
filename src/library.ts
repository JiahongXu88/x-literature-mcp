/**
 * PDF library: immutable index snapshots, SHA-256 identity + de-duplication,
 * a content-addressed derived cache (outside the repo and outside the PDF root),
 * PyMuPDF worker invocation, page-level quality flags.
 *
 * Concurrency model — several tool calls in one process, several processes on one
 * cache directory:
 *  - Every tool call captures one immutable Snapshot and reads only from it. A
 *    rescan publishes a new snapshot with a new generation; it never mutates one
 *    that is in use, so no call can observe a half-built index.
 *  - Scans and whole-library indexing are single-flight per process.
 *  - Extraction is single-flight per paper per process. Across processes the
 *    content-addressed cache file is the meeting point (write-once, see store.ts).
 *  - A rescan that fails keeps the previous snapshot and says so (`View.stale`).
 *  - The worker never sees a file path: it receives the PDF bytes on stdin, checks
 *    their SHA-256 against the paper id and parses exactly those bytes. A cache
 *    entry therefore always describes the content it is named after.
 *
 * Safety: tools never receive file paths. A paper is addressed by paper_id
 * (derived from content hash); the absolute path is resolved from the snapshot and
 * re-checked to be inside the real PDF root before every read. Original PDFs are
 * only ever opened read-only.
 */

import { spawn } from "node:child_process";
import { createHash, randomInt } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readdir, readFile, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { log } from "./log.js";
import { REFERENCE_EXTRACTION_VERSION, extractReferences, type ReferenceExtraction } from "./references.js";
import { StoreError, errorCode, publishImmutable, publishMemo, readJsonFile, sweepStaleTmp } from "./store.js";

export const WORKER_VERSION = "w4";
export const EXTRACT_VERSION = `x1-${WORKER_VERSION}-${REFERENCE_EXTRACTION_VERSION}`;
/** `structuredContent` exists since this protocol version; older clients only read `content`. */
export const MIN_PROTOCOL_FOR_STRUCTURED = "2025-06-18";
const SCAN_TTL_MS = 15_000;
const FAILED_SCAN_RETRY_MS = 2_000;
const EXTRACT_CONCURRENCY = 4;
const HASH_CONCURRENCY = 16;
const DEFAULT_MAX_FILES = 5_000;
/** in-memory extractions are bounded so that a long-running process cannot grow without limit */
const MAX_MEMO_PAPERS = 1_000;
const MAX_MEMO_CHARS = 64_000_000;
const TRANSIENT_FAILURE_TTL_MS = 30_000;
const STALE_TMP_MS = 60 * 60_000;
const MAX_WORKER_STDOUT = 512 * 1024 * 1024;
/** failures that depend only on the PDF bytes (plus worker / PyMuPDF version): safe to cache */
const DOCUMENT_FAILURES = new Set(["open_failed", "encrypted", "empty", "extract_failed"]);

export class ToolError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export { log };

// ---------------- config ----------------

export type ContentMode = "full" | "meta";

export interface LibraryConfig {
  pdfRoot: string;
  cacheDir: string;
  python: string;
  workerPath: string;
  /** what the `content` text block carries next to `structuredContent` */
  contentMode: ContentMode;
  /** stop scanning after this many PDF files (the snapshot then reports fileCapReached) */
  maxFiles: number;
  receipts: boolean;
  receiptsFile: string;
  linksFile?: string;
}

/** Reads `X_LIT_<suffix>`. The pre-0.2.0 names `MOT_LIT_<suffix>` are no longer read. */
function readEnv(env: NodeJS.ProcessEnv, suffix: string): string | undefined {
  const value = env[`X_LIT_${suffix}`]?.trim();
  return value ? value : undefined;
}

function parseFlag(env: NodeJS.ProcessEnv, suffix: string): boolean {
  const raw = readEnv(env, suffix)?.toLowerCase();
  if (raw === undefined || ["0", "false", "no", "off"].includes(raw)) return false;
  if (["1", "true", "yes", "on"].includes(raw)) return true;
  throw new Error(`X_LIT_${suffix} must be 1/0, true/false, yes/no or on/off (got: ${raw})`);
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): LibraryConfig {
  const pdfRoot = readEnv(env, "PDF_ROOT");
  if (pdfRoot === undefined) {
    if (env.MOT_LIT_PDF_ROOT !== undefined) {
      throw new Error("MOT_LIT_PDF_ROOT is no longer read (removed in 0.3.0): rename the variable to X_LIT_PDF_ROOT");
    }
    throw new Error("X_LIT_PDF_ROOT is not set (absolute path of the PDF folder)");
  }
  if (!isAbsolute(pdfRoot)) {
    throw new Error(`X_LIT_PDF_ROOT must be an absolute path: ${pdfRoot}`);
  }
  const cacheDir = readEnv(env, "CACHE_DIR") ?? join(tmpdir(), "x-literature-mcp-cache");
  if (!isAbsolute(cacheDir)) {
    throw new Error(`X_LIT_CACHE_DIR must be an absolute path: ${cacheDir}`);
  }
  const python = readEnv(env, "PYTHON") ?? (process.platform === "win32" ? "python" : "python3");
  const here = dirname(fileURLToPath(import.meta.url));
  const resolvedCache = resolve(cacheDir);
  const contentMode = readEnv(env, "CONTENT_MODE")?.toLowerCase() ?? "full";
  if (contentMode !== "full" && contentMode !== "meta") {
    throw new Error(`X_LIT_CONTENT_MODE must be "full" or "meta" (got: ${contentMode})`);
  }
  const maxFilesRaw = readEnv(env, "MAX_FILES");
  const maxFiles = maxFilesRaw === undefined ? DEFAULT_MAX_FILES : Number(maxFilesRaw);
  if (!Number.isInteger(maxFiles) || maxFiles < 1) {
    throw new Error(`X_LIT_MAX_FILES must be a positive integer (got: ${maxFilesRaw})`);
  }
  const receiptsDir = readEnv(env, "RECEIPTS_DIR") ?? join(resolvedCache, "receipts");
  if (!isAbsolute(receiptsDir)) {
    throw new Error(`X_LIT_RECEIPTS_DIR must be an absolute path: ${receiptsDir}`);
  }
  const linksFile = readEnv(env, "LINKS_FILE");
  if (linksFile !== undefined && !isAbsolute(linksFile)) {
    throw new Error(`X_LIT_LINKS_FILE must be an absolute path: ${linksFile}`);
  }
  return {
    pdfRoot: resolve(pdfRoot),
    cacheDir: resolvedCache,
    python,
    workerPath: resolve(here, "..", "python", "pdf_worker.py"),
    contentMode,
    maxFiles,
    receipts: parseFlag(env, "RECEIPTS"),
    receiptsFile: join(receiptsDir, "receipts.jsonl"),
    ...(linksFile !== undefined ? { linksFile: resolve(linksFile) } : {}),
  };
}

// ---------------- data model ----------------

export interface FileRecord {
  relPath: string;
  size: number;
  mtimeMs: number;
  sha256: string;
}

export interface Paper {
  paperId: string;
  sha256: string;
  /** relative paths (POSIX separators) of all byte-identical copies, sorted; [0] is primary */
  paths: string[];
  size: number;
}

export type PageFlag = "empty_text" | "low_text" | "garbled_text" | "two_column_layout";

export interface PageRecord {
  page: number;
  text: string;
  chars: number;
  imageCount: number;
  flags: PageFlag[];
  /** SHA-256 (hex) of `text` (UTF-8): lets a reader prove that re-joined chunks are the complete page */
  text_sha256: string;
}

export interface HeadingRecord {
  page: number;
  text: string;
  signal: string;
}

export interface Extraction {
  extractVersion: string;
  sha256: string;
  status: "ok" | "partial" | "failed";
  error?: { code: string; message: string };
  pageCount: number;
  pymupdfVersion?: string;
  /** the PDF file was damaged and repaired by the parser: text may be missing (status is then partial) */
  repaired?: true;
  title?: { text: string; method: "pdf_metadata" | "largest_font_line_page1"; confidence: "medium" | "low" };
  toc: Array<[number, string, number]>;
  headings: HeadingRecord[];
  pages: PageRecord[];
  references: ReferenceExtraction;
  notes: string[];
  /** SHA-256 over the page hashes: identifies the extracted text of this cache entry */
  text_digest: string;
}

interface WorkerExtract {
  ok: boolean;
  code?: string;
  error?: string;
  workerVersion?: string;
  sha256?: string;
  pymupdfVersion?: string;
  pageCount: number;
  metadataTitle: string;
  largestFontLine: string;
  toc: Array<[number, string, number]>;
  headings: Array<{ page: number; text: string; signal: string }>;
  pages: Array<{ page: number; blocks: Array<{ text: string; bbox?: number[] }>; imageCount: number; twoColumn: boolean }>;
  isEncryptedFlag: boolean;
  repaired?: boolean;
  notes: string[];
}

export interface RenderResult {
  page: number;
  pageCount: number;
  width: number;
  height: number;
  scale: number;
  mimeType: string;
  /** SHA-256 of the bytes that were rendered (echoed by the worker after verifying them) */
  sha256: string;
  data: string;
}

/** An immutable view of the PDF folder. Published atomically; never modified afterwards. */
export interface Snapshot {
  /** process-local counter: increases by one whenever a scan finds a different file set */
  readonly generation: number;
  readonly realRoot: string;
  readonly files: readonly FileRecord[];
  readonly papers: ReadonlyMap<string, Paper>;
  /** paper ids in file-name order */
  readonly order: readonly string[];
  /** when this exact file set was first indexed by this process */
  readonly scannedAt: number;
  /** the file cap (X_LIT_MAX_FILES) was reached: files beyond it are NOT indexed */
  readonly fileCapReached: boolean;
  readonly unreadableDirs: number;
  readonly unreadableFiles: number;
  readonly byPath: ReadonlyMap<string, FileRecord>;
}

export interface View {
  snapshot: Snapshot;
  /** last time the folder was successfully compared with the snapshot */
  checkedAt: number;
  /** true when the latest rescan failed and the previous snapshot is still being served */
  stale: boolean;
  /** error code of that failed rescan */
  staleReason: string | null;
  /** its message */
  staleMessage: string | null;
}

export type PaperIndexState = { status: "ok"; code?: undefined } | { status: "partial"; code?: undefined } | { status: "failed"; code: string } | { status: "error"; code: string };

export interface IndexSummary {
  /** parsed in this run */
  extracted: number;
  /** taken from the cache or memory */
  cached: number;
  ok: number;
  partial: number;
  failed: Array<{ paper_id: string; code: string }>;
  /** environment / worker problems (not a property of the PDF): not cached, retried on the next call */
  errors: Array<{ paper_id: string; code: string }>;
}

// ---------------- library ----------------

const sha256Hex = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");
const textVersion = (digest: string): string => digest.slice(0, 16);

export class Library {
  /** cache health for diagnostics; a cache that cannot be written only costs speed */
  readonly cacheHealth = { writeErrors: 0, lastError: undefined as string | undefined };
  private current: Snapshot | undefined;
  private generation = 0;
  private lastCheck = 0;
  private retryAfter = 0;
  private lastScanError: string | null = null;
  private lastScanMessage: string | null = null;
  private scanInflight: Promise<Snapshot> | undefined;
  private memo = new Map<string, Extraction>();
  private memoChars = 0;
  private inflight = new Map<string, Promise<Extraction>>();
  private transient = new Map<string, { until: number; error: ToolError }>();
  private indexed: { generation: number; summary: IndexSummary } | undefined;
  private indexInflight: { key: string; promise: Promise<IndexSummary> } | undefined;
  private states = new Map<string, PaperIndexState>();
  /** paths whose memoized hash proved wrong: always re-hashed until the manifest is rewritten */
  private distrust = new Set<string>();
  private swept = false;

  constructor(readonly config: LibraryConfig) {}

  // ---- snapshots ----

  /**
   * The index snapshot to use. Within the TTL the current snapshot is returned as is;
   * otherwise the folder is rescanned (single-flight). `force` bypasses the TTL,
   * `rehash` also re-reads every file instead of trusting size/mtime.
   */
  async view(options: { force?: boolean; rehash?: boolean } = {}): Promise<View> {
    const force = options.force === true;
    if (!force && this.current !== undefined) {
      // within the TTL the snapshot is used as is; it only counts as stale when the latest scan of it failed
      if (Date.now() - this.lastCheck < SCAN_TTL_MS) return { snapshot: this.current, checkedAt: this.lastCheck, stale: this.lastScanError !== null, staleReason: this.lastScanError, staleMessage: this.lastScanMessage };
      if (Date.now() < this.retryAfter) return { snapshot: this.current, checkedAt: this.lastCheck, stale: true, staleReason: this.lastScanError, staleMessage: this.lastScanMessage };
    }
    const rehash = options.rehash === true;
    let pending = this.scanInflight;
    if (pending === undefined || rehash) {
      const run = this.performScan(rehash);
      const tracked = run.finally(() => {
        if (this.scanInflight === tracked) this.scanInflight = undefined;
      });
      this.scanInflight = tracked;
      pending = tracked;
    }
    try {
      const snapshot = await pending;
      this.lastScanError = null;
      this.lastScanMessage = null;
      return { snapshot, checkedAt: this.lastCheck, stale: false, staleReason: null, staleMessage: null };
    } catch (error) {
      const code = error instanceof ToolError ? error.code : "rescan_failed";
      const message = error instanceof Error ? error.message : String(error);
      if (this.current === undefined) {
        log(`scan failed (${code}): ${message}`);
        throw error;
      }
      this.retryAfter = Date.now() + FAILED_SCAN_RETRY_MS;
      this.lastScanError = code;
      this.lastScanMessage = message;
      log(`rescan failed (${code}: ${message}); keeping index generation ${this.current.generation}`);
      return { snapshot: this.current, checkedAt: this.lastCheck, stale: true, staleReason: this.lastScanError, staleMessage: this.lastScanMessage };
    }
  }

  private async performScan(rehash: boolean): Promise<Snapshot> {
    let realRoot: string;
    let rootStat;
    try {
      realRoot = await realpath(this.config.pdfRoot);
      rootStat = await stat(realRoot);
    } catch {
      throw new ToolError("pdf_root_missing", `PDF root not accessible: ${this.config.pdfRoot}`);
    }
    if (!rootStat.isDirectory()) {
      throw new ToolError("pdf_root_missing", `PDF root is not a directory: ${this.config.pdfRoot}`);
    }
    if (isInside(realRoot, this.config.cacheDir)) {
      throw new ToolError("bad_config", "X_LIT_CACHE_DIR must not be inside X_LIT_PDF_ROOT");
    }
    const memo = rehash ? new Map<string, FileRecord>() : await this.readManifest(realRoot);
    const walked = await walkPdfs(realRoot, this.config.maxFiles);
    const records: FileRecord[] = [];
    let unreadableFiles = 0;
    let cursor = 0;
    const hashers = Array.from({ length: Math.min(HASH_CONCURRENCY, walked.files.length) }, async () => {
      while (cursor < walked.files.length) {
        const abs = walked.files[cursor++]!;
        const relPath = relative(realRoot, abs).split(sep).join("/");
        try {
          const st = await stat(abs);
          const prev = this.distrust.has(relPath) ? undefined : memo.get(relPath);
          const sha256 = prev !== undefined && prev.size === st.size && prev.mtimeMs === st.mtimeMs ? prev.sha256 : await hashFile(abs);
          records.push({ relPath, size: st.size, mtimeMs: st.mtimeMs, sha256 });
        } catch (error) {
          unreadableFiles += 1;
          log(`cannot read ${relPath}: ${errorCode(error) ?? String(error)}`);
        }
      }
    });
    await Promise.all(hashers);
    records.sort((a, b) => a.relPath.localeCompare(b.relPath, "zh-Hans-CN"));
    const papers = new Map<string, Paper>();
    const order: string[] = [];
    for (const file of records) {
      const paperId = `p${file.sha256.slice(0, 16)}`;
      const existing = papers.get(paperId);
      if (existing !== undefined) {
        existing.paths.push(file.relPath);
      } else {
        papers.set(paperId, { paperId, sha256: file.sha256, paths: [file.relPath], size: file.size });
        order.push(paperId);
      }
    }
    if (this.current !== undefined && sameIndex(this.current, realRoot, records)) {
      this.lastCheck = Date.now();
      return this.current;
    }
    this.generation += 1;
    this.distrust.clear();
    const snapshot: Snapshot = {
      generation: this.generation,
      realRoot,
      files: records,
      papers,
      order,
      scannedAt: Date.now(),
      fileCapReached: walked.truncated,
      unreadableDirs: walked.unreadableDirs,
      unreadableFiles,
      byPath: new Map(records.map((f) => [f.relPath, f])),
    };
    this.current = snapshot;
    this.lastCheck = Date.now();
    if (!this.swept) {
      this.swept = true;
      const swept = await sweepStaleTmp([this.config.cacheDir, join(this.config.cacheDir, "papers"), join(this.config.cacheDir, "manifests")], STALE_TMP_MS);
      if (swept.removed > 0) log(`removed ${swept.removed} stale temporary file(s) left by an interrupted process`);
    }
    // the manifest is only a hash memo: not writing it costs a re-hash later, nothing else
    const manifest = await publishMemo(this.manifestPath(realRoot), JSON.stringify({ v: 1, files: records }));
    if (manifest === "failed") log("could not update the hash manifest (the cache folder may be read-only); files will be re-hashed on the next start");
    return snapshot;
  }

  private manifestPath(realRoot: string): string {
    // one memo per PDF root, so roots that share a cache never overwrite each other
    const key = sha256Hex(process.platform === "win32" ? realRoot.toLowerCase() : realRoot).slice(0, 16);
    return join(this.config.cacheDir, "manifests", `${key}.json`);
  }

  private async readManifest(realRoot: string): Promise<Map<string, FileRecord>> {
    const read = await readJsonFile<{ v?: unknown; files?: unknown }>(this.manifestPath(realRoot));
    if (read.status !== "ok" || read.value.v !== 1 || !Array.isArray(read.value.files)) return new Map();
    const out = new Map<string, FileRecord>();
    for (const f of read.value.files as FileRecord[]) {
      if (typeof f?.relPath === "string" && typeof f.size === "number" && typeof f.mtimeMs === "number" && typeof f.sha256 === "string") out.set(f.relPath, f);
    }
    return out;
  }

  static scanSummary(snapshot: Snapshot): { files: number; unique: number; duplicates: number } {
    return { files: snapshot.files.length, unique: snapshot.papers.size, duplicates: snapshot.files.length - snapshot.papers.size };
  }

  listPapers(snapshot: Snapshot): Paper[] {
    return snapshot.order.map((id) => snapshot.papers.get(id)!);
  }

  /** Look a paper up in the index, rescanning once if it is not there. */
  async locate(paperId: string): Promise<{ paper: Paper; view: View }> {
    if (!/^p[0-9a-f]{16}$/u.test(paperId)) {
      throw new ToolError("invalid_paper_id", `invalid paper_id: ${JSON.stringify(paperId).slice(0, 60)} (expected p + 16 hex chars, from list_papers)`);
    }
    let view = await this.view();
    let paper = view.snapshot.papers.get(paperId);
    if (paper === undefined) {
      view = await this.view({ force: true });
      paper = view.snapshot.papers.get(paperId);
    }
    if (paper === undefined) {
      throw new ToolError(
        "unknown_paper_id",
        `unknown paper_id ${paperId}; call list_papers — a PDF whose content changed gets a new paper_id, and so does a paper added after the last scan`,
        { paper_id: paperId },
      );
    }
    return { paper, view };
  }

  /** Absolute path of the primary copy, verified to still be inside the root and unchanged. */
  private async resolvePath(paper: Paper, snapshot: Snapshot): Promise<string> {
    for (const rel of paper.paths) {
      const abs = resolve(snapshot.realRoot, ...rel.split("/"));
      let real: string;
      let st;
      try {
        real = await realpath(abs);
        st = await stat(real);
      } catch {
        continue;
      }
      if (!isInside(snapshot.realRoot, real)) {
        throw new ToolError("path_escape", "resolved path escapes the PDF root");
      }
      const record = snapshot.byPath.get(rel);
      if (record !== undefined && record.size === st.size && record.mtimeMs === st.mtimeMs) {
        return real;
      }
    }
    await this.view({ force: true });
    throw new ToolError("file_changed", `PDF for ${paper.paperId} changed or disappeared on disk; call list_papers for its new paper_id`, { paper_id: paper.paperId });
  }

  /** The PDF bytes that belong to `paper`, verified against the indexed hash. */
  private async readSource(paper: Paper, snapshot: Snapshot): Promise<Buffer> {
    const abs = await this.resolvePath(paper, snapshot);
    const bytes = await readFile(abs);
    if (sha256Hex(bytes) !== paper.sha256) {
      // same size and mtime but different bytes: never trust the memoized hash for these paths again
      for (const rel of paper.paths) this.distrust.add(rel);
      throw new ToolError("source_changed", `PDF bytes of ${paper.paperId} no longer match the indexed SHA-256; call refresh_index and then list_papers`, {
        paper_id: paper.paperId,
      });
    }
    return bytes;
  }

  // ---- extraction & cache ----

  private cachePath(sha256: string): string {
    return join(this.config.cacheDir, "papers", `${sha256}.${EXTRACT_VERSION}.json`);
  }

  private remember(key: string, extraction: Extraction): void {
    const previous = this.memo.get(key);
    if (previous !== undefined) this.memoChars -= memoSize(previous);
    this.memo.delete(key);
    this.memo.set(key, extraction);
    this.memoChars += memoSize(extraction);
    while (this.memo.size > MAX_MEMO_PAPERS || this.memoChars > MAX_MEMO_CHARS) {
      const oldest = this.memo.keys().next().value;
      if (oldest === undefined || oldest === key) break;
      const evicted = this.memo.get(oldest)!;
      this.memo.delete(oldest);
      this.memoChars -= memoSize(evicted);
    }
  }

  /** Cached extraction only (no parsing); undefined when not yet indexed. */
  async cachedExtraction(paper: Paper): Promise<Extraction | undefined> {
    const hit = this.memo.get(paper.sha256) ?? (await this.loadCache(paper.sha256)).extraction;
    if (hit !== undefined) this.remember(paper.sha256, hit);
    return hit;
  }

  /** `quiet` suppresses the diagnostic line (used for the second look right before parsing). */
  private async loadCache(sha256: string, quiet = false): Promise<{ extraction?: Extraction; corrupt?: string; errored?: boolean }> {
    const read = await readJsonFile<Extraction>(this.cachePath(sha256));
    const say = (message: string): void => {
      if (!quiet) log(message);
    };
    if (read.status === "ok") {
      const problem = validateExtraction(read.value, sha256);
      if (problem === undefined) return { extraction: read.value };
      say(`cache entry ${sha256.slice(0, 12)} is ${problem}; parsing the PDF again`);
      return { corrupt: problem };
    }
    if (read.status === "corrupt") {
      say(`cache entry ${sha256.slice(0, 12)} is not valid JSON (${read.message.slice(0, 80)}); parsing the PDF again`);
      return { corrupt: "not valid JSON" };
    }
    if (read.status === "error") say(`cache entry ${sha256.slice(0, 12)} cannot be read (${read.code}); parsing the PDF again`);
    return { errored: read.status === "error" };
  }

  async extraction(paper: Paper, snapshot: Snapshot, force = false): Promise<{ extraction: Extraction; fromCache: boolean }> {
    const key = paper.sha256;
    if (!force) {
      const hit = this.memo.get(key);
      if (hit !== undefined) return { extraction: hit, fromCache: true };
      const disk = await this.loadCache(key);
      if (disk.extraction !== undefined) {
        this.remember(key, disk.extraction);
        return { extraction: disk.extraction, fromCache: true };
      }
    }
    let pending = this.inflight.get(key);
    if (pending === undefined) {
      const run = this.runExtraction(paper, snapshot, force);
      const tracked = run.finally(() => {
        if (this.inflight.get(key) === tracked) this.inflight.delete(key);
      });
      this.inflight.set(key, tracked);
      pending = tracked;
    }
    return { extraction: await pending, fromCache: false };
  }

  private async runExtraction(paper: Paper, snapshot: Snapshot, force: boolean): Promise<Extraction> {
    if (force) this.transient.delete(paper.sha256);
    else {
      // another process may have published this entry while we were waiting
      const again = await this.loadCache(paper.sha256, true);
      if (again.extraction !== undefined) {
        this.remember(paper.sha256, again.extraction);
        return again.extraction;
      }
      const recent = this.transient.get(paper.sha256);
      if (recent !== undefined && recent.until > Date.now()) throw recent.error;
    }
    try {
      const bytes = await this.readSource(paper, snapshot);
      const raw = (await this.runWorker(["extract", paper.sha256], bytes, 180_000)) as unknown as WorkerExtract;
      if (raw.workerVersion !== WORKER_VERSION) {
        throw new ToolError("worker_mismatch", `pdf_worker.py version ${String(raw.workerVersion)} != ${WORKER_VERSION} (rebuild or restart the server)`);
      }
      if (raw.sha256 !== paper.sha256) {
        throw new ToolError("source_changed", `pdf worker did not confirm the SHA-256 of ${paper.paperId}`, { paper_id: paper.paperId });
      }
      const extraction = buildExtraction(paper.sha256, raw);
      await this.saveCache(extraction);
      this.remember(paper.sha256, extraction);
      return extraction;
    } catch (error) {
      // only the worker's own verdicts describe the PDF; anything else is treated as an environment problem
      const toolError = error instanceof ToolError ? error : new ToolError("error", error instanceof Error ? error.message : String(error));
      if (DOCUMENT_FAILURES.has(toolError.code)) {
        // a property of these bytes: cache the failure like a result, until refresh_index(force)
        const extraction = failedExtraction(paper.sha256, toolError.code, toolError.message);
        await this.saveCache(extraction);
        this.remember(paper.sha256, extraction);
        return extraction;
      }
      // environment or worker problem: never cached on disk, not retried for a short while
      if (this.transient.get(paper.sha256) === undefined) {
        log(`extraction of ${paper.paperId} failed (${toolError.code}): ${toolError.message.slice(0, 200)}`);
      }
      this.transient.set(paper.sha256, { until: Date.now() + TRANSIENT_FAILURE_TTL_MS, error: toolError });
      throw toolError;
    }
  }

  private async saveCache(extraction: Extraction): Promise<void> {
    try {
      await publishImmutable(this.cachePath(extraction.sha256), JSON.stringify(extraction), {
        replace: true, // only replaces a file that differs: a corrupt entry of the same key
        log,
      });
    } catch (error) {
      this.cacheHealth.writeErrors += 1;
      this.cacheHealth.lastError = error instanceof StoreError ? error.message : String(error);
      log(`cache write failed (${this.cacheHealth.lastError}); serving from memory, this paper will be parsed again by a new process`);
    }
  }

  /**
   * Make sure every paper of the snapshot has an extraction (or a recorded state).
   * Single-flight per generation; repeated calls only retry papers whose previous
   * attempt hit an environment error.
   */
  async indexAll(snapshot: Snapshot, force: boolean): Promise<IndexSummary> {
    const key = `${snapshot.generation}:${force ? "force" : "normal"}`;
    const running = this.indexInflight;
    if (running !== undefined && running.key === key) return running.promise;
    const run = this.runIndexAll(snapshot, force);
    const tracked = run.finally(() => {
      if (this.indexInflight?.promise === tracked) this.indexInflight = undefined;
    });
    this.indexInflight = { key, promise: tracked };
    return tracked;
  }

  private async runIndexAll(snapshot: Snapshot, force: boolean): Promise<IndexSummary> {
    const papers = this.listPapers(snapshot);
    const sameGeneration = this.indexed?.generation === snapshot.generation;
    if (!sameGeneration) this.states.clear();
    const todo =
      force || !sameGeneration
        ? papers
        : papers.filter((paper) => {
            const state = this.states.get(paper.sha256);
            return state === undefined || state.status === "error";
          });
    const fresh = new Map<string, PaperIndexState>();
    const summary: IndexSummary = { extracted: 0, cached: 0, ok: 0, partial: 0, failed: [], errors: [] };
    let cursor = 0;
    // start at a random position: processes that index the same folder at the same
    // moment then mostly work on different papers and pick up each other's cache files
    const offset = todo.length > 0 ? randomInt(todo.length) : 0;
    const workers = Array.from({ length: Math.min(EXTRACT_CONCURRENCY, todo.length) }, async () => {
      while (cursor < todo.length) {
        const paper = todo[(cursor++ + offset) % todo.length]!;
        try {
          const { extraction, fromCache } = await this.extraction(paper, snapshot, force);
          summary[fromCache ? "cached" : "extracted"] += 1;
          const state: PaperIndexState =
            extraction.status === "failed"
              ? { status: "failed", code: extraction.error?.code ?? "failed" }
              : { status: extraction.status, code: undefined };
          fresh.set(paper.sha256, state);
          this.states.set(paper.sha256, state);
        } catch (error) {
          if (error instanceof ToolError && error.code === "worker_unavailable") throw error;
          const state: PaperIndexState = { status: "error", code: error instanceof ToolError ? error.code : "error" };
          fresh.set(paper.sha256, state);
          this.states.set(paper.sha256, state);
        }
      }
    });
    await Promise.all(workers);
    let known = 0;
    // tally over the whole library: what this run learned, else what an earlier run of the same generation learned
    for (const paper of papers) {
      const state = fresh.get(paper.sha256) ?? this.states.get(paper.sha256);
      if (state === undefined) continue;
      if (state.status === "ok") summary.ok += 1;
      else if (state.status === "partial") summary.partial += 1;
      else if (state.status === "failed") summary.failed.push({ paper_id: paper.paperId, code: state.code });
      else summary.errors.push({ paper_id: paper.paperId, code: state.code });
      known += 1;
    }
    // papers that needed no parsing in this run were taken from the cache (or memory)
    summary.cached = Math.max(summary.cached, known - summary.extracted);
    this.indexed = { generation: snapshot.generation, summary };
    return summary;
  }

  /** Index state of a paper (only meaningful after indexAll ran for its generation). */
  stateOf(paper: Paper): PaperIndexState | undefined {
    return this.states.get(paper.sha256);
  }

  /** The snapshot currently in service (used to report what a failed refresh left untouched). */
  retained(): { generation: number; papers: number; scannedAt: string } | undefined {
    return this.current === undefined
      ? undefined
      : { generation: this.current.generation, papers: this.current.papers.size, scannedAt: new Date(this.current.scannedAt).toISOString() };
  }

  async render(paper: Paper, snapshot: Snapshot, page: number, scale: number): Promise<RenderResult> {
    const bytes = await this.readSource(paper, snapshot);
    const rendered = (await this.runWorker(["render", paper.sha256, String(page), String(scale)], bytes, 60_000)) as unknown as RenderResult;
    if (rendered.sha256 !== paper.sha256) {
      throw new ToolError("source_changed", `pdf worker did not confirm the SHA-256 of ${paper.paperId} for the rendered page`, { paper_id: paper.paperId });
    }
    return rendered;
  }

  // ---- worker ----

  /** Run pdf_worker.py with the PDF bytes on stdin. stdout must end with one JSON object. */
  private runWorker(args: string[], input: Buffer, timeout: number): Promise<Record<string, unknown>> {
    return new Promise((resolvePromise, reject) => {
      let settled = false;
      const settle = (action: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        action();
      };
      const child = spawn(this.config.python, ["-X", "utf8", this.config.workerPath, ...args], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: "utf-8" },
      });
      let stdout = "";
      let stdoutBytes = 0;
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdoutBytes += Buffer.byteLength(chunk);
        if (stdoutBytes > MAX_WORKER_STDOUT) {
          child.kill();
          settle(() => reject(new ToolError("worker_failed", "pdf worker produced more output than allowed")));
          return;
        }
        stdout += chunk;
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderr = (stderr + chunk).slice(-2000);
      });
      const timer = setTimeout(() => {
        child.kill();
        settle(() => reject(new ToolError("worker_failed", `pdf worker timed out after ${Math.round(timeout / 1000)}s`)));
      }, timeout);
      child.on("error", (error) => {
        const code = errorCode(error);
        settle(() =>
          reject(
            new ToolError(
              "worker_unavailable",
              code === "ENOENT" ? `Python not found (${this.config.python}); set X_LIT_PYTHON` : `cannot start the pdf worker: ${error.message}`,
            ),
          ),
        );
      });
      child.on("close", () => {
        settle(() => {
          const lastLine = stdout.trim().split("\n").pop() ?? "";
          let payload: Record<string, unknown> | undefined;
          try {
            payload = lastLine === "" ? undefined : (JSON.parse(lastLine) as Record<string, unknown>);
          } catch {
            payload = undefined;
          }
          if (payload === undefined) {
            reject(new ToolError("worker_failed", `pdf worker failed: ${(stderr || "no output").slice(-400)}`));
            return;
          }
          if (payload.ok !== true) {
            const code = String(payload.code ?? "worker_failed");
            reject(new ToolError(code === "dependency_missing" ? "worker_unavailable" : code, String(payload.error ?? "worker error")));
            return;
          }
          resolvePromise(payload);
        });
      });
      child.stdin.on("error", () => undefined); // the worker exiting early is reported through "close"
      child.stdin.end(input);
    });
  }
}

// ---------------- helpers ----------------

function memoSize(extraction: Extraction): number {
  return extraction.pages.reduce((n, p) => n + p.text.length, 0) + 1024;
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function sameIndex(snapshot: Snapshot, realRoot: string, records: FileRecord[]): boolean {
  if (snapshot.realRoot !== realRoot || snapshot.files.length !== records.length) return false;
  return snapshot.files.every((f, i) => {
    const g = records[i]!;
    return f.relPath === g.relPath && f.size === g.size && f.mtimeMs === g.mtimeMs && f.sha256 === g.sha256;
  });
}

async function walkPdfs(root: string, maxFiles: number): Promise<{ files: string[]; truncated: boolean; unreadableDirs: number }> {
  const out: string[] = [];
  const stack = [root];
  let unreadableDirs = 0;
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      unreadableDirs += 1;
      continue;
    }
    for (const entry of entries) {
      // symlinks / junctions are skipped: they could point outside the root
      if (entry.isSymbolicLink()) continue;
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) stack.push(abs);
      else if (entry.isFile() && /\.pdf$/iu.test(entry.name)) out.push(abs);
      if (out.length >= maxFiles) return { files: out, truncated: true, unreadableDirs };
    }
  }
  return { files: out, truncated: false, unreadableDirs };
}

function hashFile(path: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const hash = createHash("sha256");
    createReadStream(path)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolvePromise(hash.digest("hex")));
  });
}

/** Structural + content check of a cache entry; returns a reason when it cannot be trusted. */
export function validateExtraction(value: Extraction, sha256: string): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "not an object";
  if (value.extractVersion !== EXTRACT_VERSION || value.sha256 !== sha256) return "for another version or paper";
  if (!Number.isInteger(value.pageCount) || value.pageCount < 0) return "missing page_count";
  if (!Array.isArray(value.pages) || !Array.isArray(value.headings) || !Array.isArray(value.toc) || !Array.isArray(value.notes)) return "missing lists";
  if (!value.references || typeof value.references !== "object") return "missing references";
  if (value.status === "failed") {
    return typeof value.error?.code === "string" && value.pages.length === 0 ? undefined : "a damaged failure record";
  }
  if (value.status !== "ok" && value.status !== "partial") return "of unknown status";
  for (let i = 0; i < value.pages.length; i += 1) {
    const page = value.pages[i]!;
    if (typeof page?.text !== "string" || page.page !== i + 1 || !Array.isArray(page.flags)) return `damaged (page ${i + 1})`;
    if (page.text_sha256 !== sha256Hex(page.text)) return `damaged (page ${i + 1} text does not match its hash)`;
  }
  if (value.text_digest !== digestOf(value.pages)) return "damaged (page hashes do not match the text digest)";
  return undefined;
}

export const textVersionOf = (extraction: Extraction): string => textVersion(extraction.text_digest);
export const pageTextVersion = (page: PageRecord): string => textVersion(page.text_sha256);

function digestOf(pages: PageRecord[]): string {
  return sha256Hex(pages.map((p) => p.text_sha256).join(""));
}

function failedExtraction(sha256: string, code: string, message: string): Extraction {
  return {
    extractVersion: EXTRACT_VERSION,
    sha256,
    status: "failed",
    error: { code, message: message.slice(0, 400) },
    pageCount: 0,
    toc: [],
    headings: [],
    pages: [],
    references: { version: REFERENCE_EXTRACTION_VERSION, status: "not_found", style: "unknown", entries: [], issues: ["extraction failed"] },
    notes: [],
    text_digest: sha256Hex(""),
  };
}

/** share of replacement / private-use / control characters */
function garbledRatio(text: string): number {
  let bad = 0;
  let total = 0;
  for (const ch of text) {
    if (/\s/u.test(ch)) continue;
    total += 1;
    const code = ch.codePointAt(0) ?? 0;
    if (code === 0xfffd || (code >= 0xe000 && code <= 0xf8ff) || code < 0x20) bad += 1;
  }
  return total === 0 ? 0 : bad / total;
}

/** lines repeated on >= 3 pages (running headers / footers) */
export function repeatedLines(pages: Array<{ blocks: Array<{ text: string }> }>): Set<string> {
  const counts = new Map<string, number>();
  for (const page of pages) {
    const seen = new Set<string>();
    for (const block of page.blocks) {
      for (const line of block.text.split("\n")) {
        const t = line.replace(/\s+/g, " ").trim();
        if (t.length >= 4 && t.length <= 80) seen.add(t);
      }
    }
    for (const t of seen) counts.set(t, (counts.get(t) ?? 0) + 1);
  }
  const threshold = Math.max(3, Math.ceil(pages.length * 0.4));
  return new Set([...counts].filter(([, n]) => n >= threshold).map(([t]) => t));
}

function plausibleTitle(text: string): boolean {
  const t = text.trim();
  if (t.length < 4 || t.length > 300 || /^\d+$/u.test(t) || t.includes("@")) return false;
  const lower = t.toLowerCase();
  if (["untitled", "microsoft word", "document"].includes(lower) || /\.(docx?|tex|pdf|caj)$/iu.test(lower) || lower.startsWith("microsoft word -")) return false;
  return /[一-鿿]/u.test(t) || t.split(/\s+/u).length >= 3;
}

export function buildExtraction(sha256: string, raw: WorkerExtract): Extraction {
  const pages: PageRecord[] = raw.pages.map((p) => {
    const text = p.blocks.map((b) => b.text).join("\n");
    const chars = text.replace(/\s+/g, "").length;
    const flags: PageFlag[] = [];
    if (chars === 0) flags.push("empty_text");
    else if (chars < 80 && p.imageCount > 0) flags.push("low_text");
    if (garbledRatio(text) > 0.05) flags.push("garbled_text");
    if (p.twoColumn) flags.push("two_column_layout");
    return { page: p.page, text, chars, imageCount: p.imageCount, flags, text_sha256: sha256Hex(text) };
  });
  const drop = repeatedLines(raw.pages);
  const references = extractReferences(
    raw.pages.map((p) => ({
      page: p.page,
      blocks: p.blocks.map((b) => b.text),
      ...(p.blocks.every((b) => Array.isArray(b.bbox) && b.bbox.length === 4) ? { boxes: p.blocks.map((b) => b.bbox!) } : {}),
    })),
    drop,
  );
  const headings = raw.headings.filter((h) => !drop.has(h.text));
  const notes = [...raw.notes];
  if (raw.isEncryptedFlag) notes.push("PDF carries an encryption flag (opened without password); content may be incomplete");
  // a file the parser had to repair (e.g. a truncated download) opens without an error but may have lost content
  const repaired = raw.repaired === true;
  if (repaired) notes.push("pdf_repaired: the PDF file is damaged and was repaired by the parser; text may be missing — check the pages with render_paper_page");
  const needsVisual = pages.filter((p) => p.flags.some((f) => f === "empty_text" || f === "low_text" || f === "garbled_text"));
  const status: Extraction["status"] = pages.length < raw.pageCount || needsVisual.length > 0 || repaired ? "partial" : "ok";
  if (pages.length < raw.pageCount) notes.push(`only ${pages.length}/${raw.pageCount} pages extracted`);
  const title = plausibleTitle(raw.metadataTitle)
    ? { text: raw.metadataTitle, method: "pdf_metadata" as const, confidence: "medium" as const }
    : plausibleTitle(raw.largestFontLine)
      ? { text: raw.largestFontLine, method: "largest_font_line_page1" as const, confidence: "low" as const }
      : undefined;
  return {
    extractVersion: EXTRACT_VERSION,
    sha256,
    status,
    pageCount: raw.pageCount,
    ...(raw.pymupdfVersion !== undefined ? { pymupdfVersion: String(raw.pymupdfVersion) } : {}),
    ...(repaired ? { repaired: true } : {}),
    ...(title !== undefined ? { title } : {}),
    toc: raw.toc,
    headings,
    pages,
    references,
    notes,
    text_digest: digestOf(pages),
  };
}
