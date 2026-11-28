/**
 * Protocol-level acceptance through the real MCP SDK client: spawn the built server
 * over stdio, initialize, list the 7 tools and call each one against synthetic PDFs
 * generated at test time. Asserts the contract that existed before 0.3.0 (names,
 * inputs, legacy output fields) plus the structured-output contract of 0.3.0.
 */

import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PYTHON, TOOLS, baseEnv } from "./helpers/wire.js";

const ROOT = resolve(import.meta.dirname, "..");
const SERVER = join(ROOT, "dist", "server.js");

let work: string;
let pdfRoot: string;
let cacheDir: string;
let client: Client;

type Block = { type: string; text?: string; data?: string; mimeType?: string };

interface Out {
  isError: boolean;
  blocks: Block[];
  /** structuredContent when the tool sent it, else the parsed text */
  json: any;
  structured: any;
  text: string;
}

async function call(name: string, args: Record<string, unknown> = {}): Promise<Out> {
  const result = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Block[]; structuredContent?: Record<string, unknown> };
  const text = result.content.filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n");
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  return { isError: result.isError === true, blocks: result.content, json: result.structuredContent ?? parsed, structured: result.structuredContent, text };
}

async function idOf(fileName: string): Promise<string> {
  const { json } = await call("list_papers", {});
  return json.papers.find((p: any) => p.file_name === fileName).paper_id;
}

beforeAll(async () => {
  work = mkdtempSync(join(tmpdir(), "x-lit-test-"));
  pdfRoot = join(work, "文献 库");
  cacheDir = join(work, "cache");
  execFileSync(PYTHON, [join(ROOT, "tests", "fixtures", "make_fixtures.py"), pdfRoot]);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: { ...baseEnv(), X_LIT_PDF_ROOT: pdfRoot, X_LIT_CACHE_DIR: cacheDir } as Record<string, string>,
    stderr: "pipe",
  });
  client = new Client({ name: "e2e", version: "0.0.0" });
  await client.connect(transport);
}, 60_000);

afterAll(async () => {
  await client?.close();
  rmSync(work, { recursive: true, force: true });
});

describe("MCP stdio server (SDK client)", () => {
  it("initializes, lists exactly the 7 tools, each with an object outputSchema", async () => {
    expect(client.getServerVersion()?.name).toBe("x-literature");
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(TOOLS);
    for (const tool of tools) {
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.outputSchema?.type).toBe("object");
    }
  });

  it("refresh_index: dedupes, isolates failures, second run reuses cache", async () => {
    const first = (await call("refresh_index", {})).json;
    expect(first).toMatchObject({ files_found: 6, unique_papers: 5, duplicate_files: 1, parsed_now: 5, reused_from_cache: 0, status: "partial" });
    expect(first.failed.map((f: any) => f.code).sort()).toEqual(["encrypted", "open_failed"]);
    expect(first.scope.library).toMatchObject({ ok: 2, partial: 1, failed: 2, error: 0, not_indexed: 0 });
    const second = (await call("refresh_index", {})).json;
    expect(second).toMatchObject({ parsed_now: 0, reused_from_cache: 5 });
    const forced = (await call("refresh_index", { force: true })).json;
    expect(forced).toMatchObject({ parsed_now: 5, reused_from_cache: 0 });
  });

  it("list_papers: Chinese/space file names, duplicate alias, statuses, pagination, no full text", async () => {
    const { json, blocks } = await call("list_papers", { limit: 2, offset: 0 });
    expect(json.total).toBe(5);
    expect(json.returned).toBe(2);
    expect(json.next_offset).toBe(2);
    const all = (await call("list_papers", {})).json.papers;
    const zh = all.find((p: any) => p.file_name === "中文 样例 论文.pdf");
    expect(zh).toMatchObject({ page_count: 4, parse_status: "ok", references_found: 4 });
    expect(all.find((p: any) => p.file_name === "english paper.pdf").duplicate_paths).toEqual(["sub/copy of english.pdf"]);
    expect(all.find((p: any) => p.file_name === "broken.pdf").parse_status).toBe("failed");
    expect(blocks[0]!.text).not.toContain("马氏距离");
    expect((await call("list_papers", { query: "english" })).json.total).toBe(1);
  });

  it("get_paper_structure: inferred sections are labelled, references located, outline + source_version present", async () => {
    const { json } = await call("get_paper_structure", { paper_id: await idOf("中文 样例 论文.pdf") });
    expect(json.page_count).toBe(4);
    expect(json.bookmarks).toEqual([]);
    expect(json.sections.map((s: any) => s.text)).toEqual(expect.arrayContaining(["1 引言", "2 方法", "参考文献"]));
    expect(json.sections.every((s: any) => s.source === "inferred_heading")).toBe(true);
    expect(json.references).toMatchObject({ status: "found", entries: 4, heading: { page: 3 } });
    expect(json.pages).toHaveLength(4);
    expect(json.outline.map((s: any) => s.title)).toEqual(expect.arrayContaining(["1 引言", "2 方法", "参考文献"]));
    expect(json.outline.every((s: any) => s.source === "inferred_heading" && s.confidence === "low")).toBe(true);
    expect(json.source_version).toMatchObject({ sha256: expect.stringMatching(/^[0-9a-f]{64}$/), extract_version: expect.stringMatching(/^x1-w4-/) });
  });

  it("read_paper_pages: one JSON object, per-page records, exact continuation, re-joined text equals the page", async () => {
    const id = await idOf("中文 样例 论文.pdf");
    const full = await call("read_paper_pages", { paper_id: id, start_page: 2, end_page: 3 });
    expect(full.structured).toBeDefined();
    expect(full.structured.pages.map((p: any) => p.page)).toEqual([2, 3]);
    expect(full.structured).toMatchObject({ complete: true, truncated: false });
    expect(full.structured.next).toMatchObject({ start_page: 4, char_offset: 0 });
    expect(full.text.startsWith("{")).toBe(true);
    expect(full.text).not.toContain("=== page");

    expect(full.structured.pages[0].page_chars).toBeGreaterThan(500);
    const cut = await call("read_paper_pages", { paper_id: id, start_page: 2, end_page: 3, max_chars: 500 });
    expect(cut.structured.pages).toHaveLength(1);
    expect(cut.structured.pages[0]).toMatchObject({ page: 2, chars_returned: 500, truncated: true, from_offset: 0, to_offset: 500 });
    expect(cut.structured).toMatchObject({ complete: false, truncated: true });
    expect(cut.structured.next).toMatchObject({ start_page: 2, char_offset: 500 });
    const rest = await call("read_paper_pages", { paper_id: id, cursor: cut.structured.next });
    const page2 = (await call("read_paper_pages", { paper_id: id, start_page: 2 })).structured.pages[0].text;
    expect(cut.structured.pages[0].text + rest.structured.pages[0].text).toBe(page2);
    expect(rest.structured.pages[0]).toMatchObject({ page: 2, from_offset: 500, truncated: false });
  });

  it("read_paper_pages: page bounds and too many pages are rejected", async () => {
    const id = await idOf("中文 样例 论文.pdf");
    const out = await call("read_paper_pages", { paper_id: id, start_page: 5 });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("page_out_of_range");
    expect((await call("read_paper_pages", { paper_id: id, start_page: 3, end_page: 2 })).isError).toBe(true);
    expect((await call("read_paper_pages", { paper_id: id, start_page: 0 })).isError).toBe(true);
    expect((await call("read_paper_pages", { paper_id: id, start_page: 1, end_page: 12 })).isError).toBe(true);
  });

  it("render_paper_page: returns a decodable PNG image block plus metadata", async () => {
    const id = await idOf("中文 样例 论文.pdf");
    const out = await call("render_paper_page", { paper_id: id, page: 2, scale: 1 });
    const image = out.blocks.find((b) => b.type === "image")!;
    expect(image.mimeType).toBe("image/png");
    const bytes = Buffer.from(image.data!, "base64");
    expect(bytes.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(bytes.readUInt32BE(16)).toBe(595); // IHDR width = A4 width at scale 1
    expect(out.json).toMatchObject({ paper_id: id, page: 2, page_count: 4, scale: 1, source_sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect((await call("render_paper_page", { paper_id: id, page: 99 })).isError).toBe(true);
  });

  it("get_paper_references: cross-page entry keeps page_start/page_end; fields and ids are candidates", async () => {
    const { json } = await call("get_paper_references", { paper_id: await idOf("中文 样例 论文.pdf") });
    expect(json.total).toBe(4);
    expect(json).toMatchObject({ returned: 4, truncated: false, next_offset: null });
    expect(json.entries[2]).toMatchObject({ number: 3, page_start: 3, page_end: 4 });
    expect(json.entries[0].fields).toMatchObject({ title: "基于检测的多目标跟踪综述", year: 2021 });
    expect(json.entries[0].quality).toEqual({ year: "verified_by_pattern" });
    expect(json.excluded).toEqual([]);
    expect(json.extraction_method).toContain("r5.pt-v4n3");
    const en = (await call("get_paper_references", { paper_id: await idOf("english paper.pdf") })).json;
    expect(en.entries[1].fields.doi).toBe("10.1234/test.2020.01");
    expect(en.entries[1].ids.doi).toEqual({ value: "10.1234/test.2020.01", url: "https://doi.org/10.1234/test.2020.01" });
    expect(en.entries[0].ids).toBeUndefined(); // nothing printed that looks like an identifier
    const blank = (await call("get_paper_references", { paper_id: await idOf("blank.pdf") })).json;
    expect(blank).toMatchObject({ status: "not_found", total: 0 });
    const paged = (await call("get_paper_references", { paper_id: await idOf("中文 样例 论文.pdf"), offset: 1, limit: 2 })).json;
    expect(paged.entries.map((e: any) => e.number)).toEqual([2, 3]);
    expect(paged).toMatchObject({ next_offset: 3, returned: 2, truncated: true });
  });

  it("search_papers: Chinese across line break, hit is reproducible with read_paper_pages", async () => {
    const { json } = await call("search_papers", { query: "卡尔曼滤波" });
    expect(json.papers_unavailable).toHaveLength(2);
    expect(json).toMatchObject({ mode: "page_and", hit_unit: "page", status: "ok" });
    const hit = json.hits.find((h: any) => h.page === 1);
    expect(hit.file_name).toBe("中文 样例 论文.pdf");
    expect(hit.terms[0]).toMatchObject({ term: "卡尔曼滤波", count: 1, char_offset: hit.char_offset });
    const page = await call("read_paper_pages", { paper_id: hit.reread.paper_id, start_page: hit.reread.start_page });
    expect(page.structured.pages[0].text.replace(/\s+/g, "")).toContain("卡尔曼滤波");
    // the reported offset points at the term in the original page text
    expect(page.structured.pages[0].text.slice(hit.char_offset).replace(/\s+/g, "").startsWith("卡尔曼滤波")).toBe(true);
    const scoped = (await call("search_papers", { query: "Kalman", paper_ids: [await idOf("english paper.pdf")] })).json;
    expect(scoped.hits).toHaveLength(1);
    expect(scoped.scope.searched.paper_ids_filter).toBe(true);
    expect((await call("search_papers", { query: "卡尔曼 不存在的词" })).json).toMatchObject({ status: "no_hits", total_hit_pages: 0, note: expect.stringContaining("says nothing about the literature") });
  });

  it("rejects invalid input: empty/long query, bad or unknown paper_id, path-like ids", async () => {
    expect((await call("search_papers", { query: "   " })).isError).toBe(true);
    expect((await call("search_papers", { query: "x".repeat(201) })).isError).toBe(true);
    expect((await call("search_papers", { query: "a b c d e f g h i j k" })).json.error).toBe("invalid_query");
    expect((await call("read_paper_pages", { paper_id: "..\\..\\Windows\\win.ini", start_page: 1 })).isError).toBe(true);
    expect((await call("render_paper_page", { paper_id: "C:/Windows/win.ini", page: 1 })).isError).toBe(true);
    const unknown = await call("get_paper_structure", { paper_id: "p0000000000000000" });
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toContain("unknown_paper_id");
    const failed = await call("read_paper_pages", { paper_id: await idOf("encrypted.pdf"), start_page: 1 });
    expect(failed.isError).toBe(true);
    expect(failed.text).toContain("encrypted");
  });

  it("changed PDF content invalidates its cache and its paper_id; originals are never written", async () => {
    const before = await idOf("中文 样例 论文.pdf");
    const englishMtime = statSync(join(pdfRoot, "english paper.pdf")).mtimeMs;
    execFileSync(PYTHON, [join(ROOT, "tests", "fixtures", "make_fixtures.py"), pdfRoot, "variant"]);
    const refreshed = (await call("refresh_index", {})).json;
    expect(refreshed).toMatchObject({ parsed_now: 1, reused_from_cache: 4 });
    const after = await idOf("中文 样例 论文.pdf");
    expect(after).not.toBe(before);
    expect((await call("get_paper_structure", { paper_id: before })).isError).toBe(true);
    expect((await call("get_paper_structure", { paper_id: after })).json.title_candidate.text).toContain("修订版");
    expect(statSync(join(pdfRoot, "english paper.pdf")).mtimeMs).toBe(englishMtime);
  });
});

describe("process behaviour", () => {
  it("stdout carries only JSON-RPC; missing X_LIT_PDF_ROOT fails fast on stderr", async () => {
    const child = spawn(process.execPath, [SERVER], { env: { ...baseEnv(), X_LIT_PDF_ROOT: "" } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const code = await new Promise<number | null>((r) => child.on("exit", r));
    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toContain("X_LIT_PDF_ROOT");

    const legacy = spawn(process.execPath, [SERVER], { env: { ...baseEnv(), X_LIT_PDF_ROOT: "", MOT_LIT_PDF_ROOT: "C:/nowhere" } });
    let legacyErr = "";
    legacy.stderr.on("data", (d) => (legacyErr += d));
    const legacyCode = await new Promise<number | null>((r) => legacy.on("exit", r));
    expect(legacyCode).toBe(2);
    expect(legacyErr).toContain("MOT_LIT_PDF_ROOT");

    const ok = spawn(process.execPath, [SERVER], { env: { ...baseEnv(), X_LIT_PDF_ROOT: pdfRoot, X_LIT_CACHE_DIR: cacheDir } });
    let out = "";
    ok.stdout.on("data", (d) => (out += d));
    ok.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "0" } } })}\n`);
    await new Promise((r) => setTimeout(r, 1500));
    ok.kill();
    const lines = out.trim().split("\n");
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(JSON.parse(line).jsonrpc).toBe("2.0");
  });
});
