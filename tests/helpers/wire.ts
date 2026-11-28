/**
 * Test helpers: a raw stdio JSON-RPC client (no SDK client, so tests see the exact
 * wire result) and fixture generation.
 *
 * Everything runs in a fresh temp folder: PDF root, cache and (optionally) receipt /
 * links files. Nothing touches a real library.
 */

import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
export const ROOT = resolve(import.meta.dirname, "..", "..");
export const SERVER = join(ROOT, "dist", "server.js");
export const FIXTURES = join(ROOT, "tests", "fixtures", "make_fixtures.py");
export const PYTHON = process.env.X_LIT_PYTHON ?? (process.platform === "win32" ? "python" : "python3");
export const TOOLS = ["get_paper_references", "get_paper_structure", "list_papers", "read_paper_pages", "refresh_index", "render_paper_page", "search_papers"];

export type Block = { type: string; text?: string; data?: string; mimeType?: string };
export type Env = Record<string, string | undefined>;

export interface Work {
  dir: string;
  pdfRoot: string;
  cacheDir: string;
  env: Env;
}

export type FixtureSet = "base" | "variant" | "extended";

/** base = the six basic files, extended = the edge-case / gold-set papers in <root>/extended, variant = the rewritten Chinese paper */
export function makeWork(prefix: string, fixtures: FixtureSet[] = ["base"], env: Env = {}): Work {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const pdfRoot = join(dir, "文献 library");
  for (const set of fixtures) execFileSync(PYTHON, [FIXTURES, pdfRoot, ...(set === "base" ? [] : [set])]);
  const cacheDir = join(dir, "cache");
  return { dir, pdfRoot, cacheDir, env: { X_LIT_PDF_ROOT: pdfRoot, X_LIT_CACHE_DIR: cacheDir, X_LIT_PYTHON: PYTHON, ...env } };
}

export function removeWork(work: Work): void {
  rmSync(work.dir, { recursive: true, force: true });
}

/** file name -> paper_id of everything `list_papers` knows (the file name is the first path component after the root) */
export async function paperIds(wire: Wire): Promise<Map<string, string>> {
  const list = await wire.call("list_papers", { limit: 200 });
  expectOk(list);
  return new Map((list.structured!.papers as Array<{ paper_id: string; path: string }>).map((p) => [p.path, p.paper_id]));
}

/** every regular file below `dir`, as POSIX-style relative paths */
export function filesBelow(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string, rel: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(join(current, entry.name), childRel);
      else out.push(childRel);
    }
  };
  if (existsSync(dir)) walk(dir, "");
  return out.sort();
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** What a test server inherits from the developer's shell: everything except the optional-feature settings, which each test states itself. */
export function baseEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^X_LIT_(DISCOVERY|OA_DOWNLOAD|OPENALEX|TEST_)/u.test(key)) delete env[key];
  }
  return env;
}

export interface CallRecord {
  name: string;
  args: Record<string, unknown>;
  ms: number;
  ok: boolean;
  isError: boolean;
  error?: { error: string; message: string } & Record<string, unknown>;
  /** joined text blocks */
  text: string;
  /** structuredContent when present */
  structured?: Record<string, unknown>;
  blocks: Block[];
  raw: Record<string, unknown>;
}

export interface InitializeResult {
  protocolVersion?: string;
  serverInfo?: { name?: string; version?: string };
  instructions?: string;
  capabilities?: unknown;
}

/** Minimal MCP client over newline-delimited JSON-RPC on stdio. */
export class Wire {
  private child?: ReturnType<typeof spawn>;
  private pending = new Map<number, (message: Record<string, unknown>) => void>();
  private nextId = 1;
  private exited?: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  private exitInfo?: { code: number | null; signal: NodeJS.Signals | null };
  private buffer = "";
  stderr = "";
  nonJsonStdout: string[] = [];

  pid: number | undefined;
  /** the initialize response (JSON-RPC message) */
  initialize: Record<string, unknown> = {};

  private constructor() {}

  static async start(env: Env, protocolVersion = "2025-06-18", clientName = "x-lit-test"): Promise<Wire> {
    const wire = new Wire();
    const child = spawn(process.execPath, [SERVER], { env: { ...baseEnv(), ...env }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    wire.child = child;
    wire.pid = child.pid;
    wire.exited = new Promise((r) => {
      child.on("exit", (code, signal) => {
        wire.exitInfo = { code, signal };
        for (const resolvePending of wire.pending.values()) resolvePending({ exited: true });
        wire.pending.clear();
        r({ code, signal });
      });
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      wire.stderr = (wire.stderr + chunk).slice(-200_000);
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      wire.buffer += chunk;
      let newline;
      while ((newline = wire.buffer.indexOf("\n")) >= 0) {
        const line = wire.buffer.slice(0, newline);
        wire.buffer = wire.buffer.slice(newline + 1);
        if (line.trim() === "") continue;
        let message: Record<string, unknown>;
        try {
          message = JSON.parse(line) as Record<string, unknown>;
        } catch {
          wire.nonJsonStdout.push(line.slice(0, 200));
          continue;
        }
        const id = message.id;
        if (typeof id === "number" && wire.pending.has(id)) {
          const resolvePending = wire.pending.get(id)!;
          wire.pending.delete(id);
          resolvePending(message);
        }
      }
    });
    const init = await wire.request("initialize", { protocolVersion, capabilities: {}, clientInfo: { name: clientName, version: "0" } }, 60_000);
    if (init.error !== undefined || init.result === undefined) throw new Error(`initialize failed: ${JSON.stringify(init).slice(0, 300)}`);
    wire.initialize = init;
    wire.child!.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    return wire;
  }

  get negotiated(): string | undefined {
    return this.initializeResult.protocolVersion;
  }

  get initializeResult(): InitializeResult {
    return (this.initialize.result ?? {}) as InitializeResult;
  }

  request(method: string, params: Record<string, unknown>, timeoutMs = 120_000): Promise<Record<string, unknown>> {
    return new Promise((resolvePromise) => {
      if (this.exitInfo !== undefined) {
        resolvePromise({ exited: true, code: this.exitInfo.code });
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolvePromise({ timeout: true });
      }, timeoutMs);
      this.pending.set(id, (message) => {
        clearTimeout(timer);
        resolvePromise(message);
      });
      this.child!.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  /** Tool call; never throws. `ok` = a non-error result arrived. */
  async call(name: string, args: Record<string, unknown> = {}, timeoutMs = 240_000): Promise<CallRecord> {
    const started = performance.now();
    const message = await this.request("tools/call", { name, arguments: args }, timeoutMs);
    const record: CallRecord = { name, args, ms: Math.round(performance.now() - started), ok: false, isError: false, text: "", blocks: [], raw: message };
    if (message.timeout === true || message.error !== undefined || message.result === undefined) {
      record.isError = true;
      record.error = message.timeout === true ? { error: "timeout", message: "no answer" } : { error: "rpc_error", message: String((message.error as { message?: string })?.message ?? "server exited") };
      return record;
    }
    const result = message.result as { content?: Block[]; structuredContent?: Record<string, unknown>; isError?: boolean };
    record.blocks = result.content ?? [];
    record.text = record.blocks.filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n");
    record.structured = result.structuredContent;
    record.isError = result.isError === true;
    if (record.isError) {
      try {
        record.error = JSON.parse(record.text) as CallRecord["error"];
      } catch {
        record.error = { error: "text", message: record.text.slice(0, 300) };
      }
    }
    record.ok = !record.isError;
    return record;
  }

  async close(): Promise<void> {
    if (this.exitInfo !== undefined || this.child === undefined) return;
    try {
      this.child!.stdin!.end();
    } catch {
      // already gone
    }
    const gone = await Promise.race([this.exited, new Promise<void>((r) => setTimeout(r, 4000))]);
    if (gone === undefined) this.child.kill();
  }

  /** Kill the server process at once (crash injection); waits until it is gone. */
  async crash(): Promise<void> {
    if (this.child === undefined || this.exitInfo !== undefined) return;
    this.child.kill();
    await this.exited;
  }

  get isExited(): boolean {
    return this.exitInfo !== undefined;
  }
}

export const textOf = (record: CallRecord): Record<string, any> => record.structured ?? (JSON.parse(record.text) as Record<string, any>);

/** Follow `next` until it is null and return the re-joined page texts keyed by page. */
export async function readAll(wire: Wire, paperId: string, startPage: number, maxChars?: number): Promise<{ pages: Map<number, string>; calls: number; versions: Set<string> }> {
  const pages = new Map<number, string>();
  const versions = new Set<string>();
  let cursor: Record<string, unknown> | null = null;
  let calls = 0;
  for (;;) {
    const args = cursor === null ? { paper_id: paperId, start_page: startPage, ...(maxChars !== undefined ? { max_chars: maxChars } : {}) } : { paper_id: paperId, cursor };
    const record = await wire.call("read_paper_pages", args);
    expectOk(record);
    const result = textOf(record) as { pages: Array<{ page: number; text: string }>; next: Record<string, unknown> | null; source_version: { text_sha256_16: string } };
    versions.add(result.source_version.text_sha256_16);
    for (const page of result.pages) pages.set(page.page, (pages.get(page.page) ?? "") + page.text);
    calls += 1;
    if (result.next === null) break;
    if (calls > 500) throw new Error("readAll did not terminate");
    cursor = result.next;
  }
  return { pages, calls, versions };
}

/** A successful tool call whose text channel is the JSON of structuredContent. */
export function expectOk(record: CallRecord): CallRecord {
  if (!record.ok) throw new Error(`${record.name} failed: ${JSON.stringify(record.error)}`);
  if (record.structured === undefined) throw new Error(`${record.name}: no structuredContent`);
  expectMirror(record);
  return record;
}

export function expectMirror(record: CallRecord): void {
  const text = record.blocks.filter((b) => b.type === "text").map((b) => b.text ?? "").join("");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${record.name}: text channel is not one JSON object`);
  }
  if (JSON.stringify(parsed) !== JSON.stringify(record.structured)) throw new Error(`${record.name}: text channel differs from structuredContent`);
}

/** The whole text of pages `start`..`end` in one call (no budget cut). */
export async function readWhole(wire: Wire, paperId: string, start = 1, end?: number): Promise<Array<{ page: number; text: string; text_sha256_16: string; flags: string[] }>> {
  const record = await wire.call("read_paper_pages", { paper_id: paperId, start_page: start, ...(end !== undefined ? { end_page: end } : {}), max_chars: 60_000 });
  expectOk(record);
  const result = record.structured as unknown as { pages: Array<{ page: number; text: string; text_sha256_16: string; flags: string[] }>; truncated: boolean };
  if (result.truncated) throw new Error(`readWhole: pages ${start}-${end ?? start} did not fit into one call`);
  return result.pages;
}

/** A stable projection of a result, used to compare concurrent calls with serial reference calls. */
export function fingerprint(name: string, record: CallRecord): unknown {
  if (!record.ok) return { ok: false, error: record.error };
  const s = record.structured!;
  switch (name) {
    case "list_papers":
      return { total: s.total, ids: (s.papers as Array<{ paper_id: string }>).map((p) => p.paper_id) };
    case "get_paper_structure":
      return { paper_id: s.paper_id, page_count: s.page_count, outline: s.outline, version: (s.source_version as { text_sha256_16: string }).text_sha256_16 };
    case "read_paper_pages":
      return { pages: (s.pages as Array<{ page: number; text: string }>).map((p) => [p.page, sha256(p.text).slice(0, 16)]), complete: s.complete };
    case "search_papers":
      return { status: s.status, total: s.total_hit_pages, hits: (s.hits as Array<{ paper_id: string; page: number; match_count: number; char_offset: number; rank: unknown }>).map((h) => [h.paper_id, h.page, h.match_count, h.char_offset, h.rank]) };
    case "render_paper_page":
      return { page: s.page, width: s.width, height: s.height, image: record.blocks.find((b) => b.type === "image")?.data?.length ?? 0 };
    default:
      return s;
  }
}

export function expectError(record: CallRecord, code: string): Record<string, any> {
  if (record.ok) throw new Error(`${record.name} unexpectedly succeeded`);
  if (record.structured !== undefined) throw new Error(`${record.name}: error result must not carry structuredContent`);
  const parsed = JSON.parse(record.text) as Record<string, any>;
  if (parsed.error !== code) throw new Error(`${record.name}: expected error ${code}, got ${JSON.stringify(parsed).slice(0, 300)}`);
  return parsed;
}
