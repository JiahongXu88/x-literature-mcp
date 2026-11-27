/**
 * Structured output on the wire (raw JSON-RPC, no SDK client): every tool declares an
 * object outputSchema, every successful result is ONE JSON object on both channels,
 * errors are text-only JSON, and the content mode / protocol rules hold.
 */

import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { TOOLS, Wire, expectError, expectMirror, makeWork, paperIds, removeWork, type CallRecord, type Work } from "./helpers/wire.js";

const ROOT = resolve(import.meta.dirname, "..");
const VERSION = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string };

let work: Work;
let wire: Wire;
let ids: Map<string, string>;

const textBlocks = (record: CallRecord) => record.blocks.filter((b) => b.type === "text");

/** one successful call per tool on the base fixtures */
async function callEach(w: Wire, id: Map<string, string>): Promise<CallRecord[]> {
  return [
    await w.call("list_papers", {}),
    await w.call("get_paper_structure", { paper_id: id.get("中文 样例 论文.pdf") }),
    await w.call("read_paper_pages", { paper_id: id.get("中文 样例 论文.pdf"), start_page: 1, end_page: 4 }),
    await w.call("render_paper_page", { paper_id: id.get("english paper.pdf"), page: 1 }),
    await w.call("get_paper_references", { paper_id: id.get("english paper.pdf") }),
    await w.call("search_papers", { query: "Kalman 卡尔曼" }),
    await w.call("refresh_index", {}),
  ];
}

beforeAll(async () => {
  work = makeWork("x-lit-structured-");
  wire = await Wire.start(work.env);
  ids = await paperIds(wire);
}, 120_000);

afterAll(async () => {
  await wire?.close();
  removeWork(work);
});

describe("initialize / tools list", () => {
  it("serverInfo.version equals package.json, instructions are sent, protocol 2025-06-18 is negotiated", () => {
    expect(VERSION.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(wire.negotiated).toBe("2025-06-18");
    expect(wire.initializeResult.serverInfo).toEqual({ name: "x-literature", version: VERSION.version });
    expect(wire.initializeResult.instructions).toContain("search_papers");
    expect(wire.initializeResult.instructions).toContain("0 hits says nothing");
    expect(wire.initializeResult.capabilities).toMatchObject({ tools: expect.any(Object) });
  });

  it("lists exactly the 7 tools, each with an object outputSchema whose root stays open", async () => {
    const listed = await wire.request("tools/list", {});
    const tools = (listed.result as { tools: Array<Record<string, any>> }).tools;
    expect(tools.map((t) => t.name).sort()).toEqual(TOOLS);
    for (const tool of tools) {
      expect(tool.inputSchema.type, tool.name).toBe("object");
      expect(tool.outputSchema.type, `${tool.name} outputSchema`).toBe("object");
      // a closed root would make strict clients reject any field added later
      expect(tool.outputSchema.additionalProperties, tool.name).not.toBe(false);
      expect(tool.annotations).toMatchObject({ readOnlyHint: tool.name !== "refresh_index", openWorldHint: false });
      expect(tool.description.length).toBeGreaterThan(40);
    }
  });
});

describe("default content mode (full)", () => {
  it("every successful result is one text block holding the JSON of structuredContent", async () => {
    const records = await callEach(wire, ids);
    expect(records.map((r) => r.name).sort()).toEqual([...TOOLS].sort());
    for (const record of records) {
      expect(record.ok, `${record.name}: ${JSON.stringify(record.error)}`).toBe(true);
      expect(record.structured, record.name).toBeTypeOf("object");
      expectMirror(record);
      const texts = textBlocks(record);
      expect(texts, record.name).toHaveLength(1);
      expect(record.structured!.content_mode ?? "full").toBe("full");
    }
    const render = records.find((r) => r.name === "render_paper_page")!;
    expect(render.blocks.map((b) => b.type)).toEqual(["image", "text"]);
  });

  it("the text channel is pretty-printed JSON of the same object (never a header followed by prose)", async () => {
    const read = await wire.call("read_paper_pages", { paper_id: ids.get("中文 样例 论文.pdf"), start_page: 2 });
    const text = textBlocks(read)[0]!.text!;
    expect(text.startsWith("{\n")).toBe(true);
    expect(JSON.stringify(JSON.parse(text))).toBe(JSON.stringify(read.structured));
    expect(text).not.toMatch(/^=== page/m);
  });
});

describe("errors", () => {
  it("domain errors are text-only JSON with an error code, isError, and no structuredContent", async () => {
    const unknown = await wire.call("get_paper_structure", { paper_id: "p0000000000000000" });
    expectError(unknown, "unknown_paper_id");
    const badCursor = await wire.call("read_paper_pages", { paper_id: ids.get("中文 样例 论文.pdf"), cursor: { start_page: 2, char_offset: 999_999 } });
    const parsed = expectError(badCursor, "invalid_cursor");
    expect(parsed).toMatchObject({ page: 2 });
    const stale = await wire.call("read_paper_pages", { paper_id: ids.get("中文 样例 论文.pdf"), cursor: { start_page: 2, char_offset: 10, version: "0000000000000000" } });
    expect(stale.ok).toBe(false);
    expect(stale.structured).toBeUndefined();
    expect(stale.error).toMatchObject({ error: "source_version_changed", cursor_version: "0000000000000000", current_version: expect.stringMatching(/^[0-9a-f]{16}$/) });
    const both = await wire.call("read_paper_pages", { paper_id: ids.get("中文 样例 论文.pdf"), cursor: { start_page: 2 }, start_page: 2 });
    expectError(both, "invalid_arguments");
    const tooMany = await wire.call("search_papers", { query: "a b c d e f g h i j k" });
    expectError(tooMany, "invalid_query");
    const legacyFailed = await wire.call("read_paper_pages", { paper_id: ids.get("encrypted.pdf"), start_page: 1 });
    expectError(legacyFailed, "encrypted");
    const broken = await wire.call("get_paper_structure", { paper_id: ids.get("broken.pdf") });
    expectError(broken, "open_failed");
    const range = await wire.call("read_paper_pages", { paper_id: ids.get("english paper.pdf"), start_page: 1, end_page: 9 });
    expectError(range, "page_out_of_range");
  });

  it("schema violations are reported by the SDK as isError text without structuredContent", async () => {
    for (const [name, args] of [
      ["read_paper_pages", { paper_id: "not-an-id", start_page: 1 }],
      ["search_papers", { query: "" }],
      ["render_paper_page", { paper_id: ids.get("english paper.pdf"), page: 1, scale: 9 }],
      ["list_papers", { limit: 0 }],
      ["get_paper_structure", {}],
    ] as const) {
      const record = await wire.call(name, args);
      expect(record.ok, `${name} ${JSON.stringify(args)}`).toBe(false);
      expect(record.isError).toBe(true);
      expect(record.structured).toBeUndefined();
      expect(textBlocks(record)).toHaveLength(1);
      expect(textBlocks(record)[0]!.text).toContain("Invalid arguments");
    }
  });
});

describe("X_LIT_CONTENT_MODE=meta", () => {
  let meta: Wire;

  beforeAll(async () => {
    meta = await Wire.start({ ...work.env, X_LIT_CONTENT_MODE: "meta" });
  }, 60_000);

  afterAll(async () => {
    await meta?.close();
  });

  it("read_paper_pages / get_paper_references keep page text out of the text channel and say where it is", async () => {
    const read = await meta.call("read_paper_pages", { paper_id: ids.get("中文 样例 论文.pdf"), start_page: 1, end_page: 4 });
    expect(read.ok).toBe(true);
    const projected = JSON.parse(textBlocks(read)[0]!.text!) as Record<string, any>;
    expect(read.structured!.content_mode).toBe("meta");
    expect(projected.content_mode).toBe("meta");
    expect(projected.text_in).toBe("structuredContent");
    expect(projected.pages).toHaveLength(4);
    expect(projected.pages.every((p: Record<string, unknown>) => !("text" in p))).toBe(true);
    expect(projected.pages.map((p: { chars_returned: number; text_sha256_16: string }) => [p.chars_returned, p.text_sha256_16])).toEqual(
      (read.structured!.pages as Array<{ chars_returned: number; text_sha256_16: string }>).map((p) => [p.chars_returned, p.text_sha256_16]),
    );
    const pageText = (read.structured!.pages as Array<{ text: string }>).map((p) => p.text).join("");
    expect(pageText.length).toBeGreaterThan(1000);
    for (const key of ["paper_id", "source_version", "next", "complete", "truncated", "returned", "page_count", "page_numbering"] as const) expect(JSON.stringify(projected[key])).toBe(JSON.stringify(read.structured![key]));
    // the text channel is smaller than the full copy by (about) the page text it leaves out
    const fullCopy = JSON.stringify(read.structured, null, 1);
    const saved = fullCopy.length - textBlocks(read)[0]!.text!.length;
    expect(saved).toBeGreaterThan(1000);
    expect(saved).toBeLessThan(pageText.length + 200);

    const refs = await meta.call("get_paper_references", { paper_id: ids.get("english paper.pdf") });
    const refsProjected = JSON.parse(textBlocks(refs)[0]!.text!) as Record<string, any>;
    expect(refsProjected.raw_text_in).toBe("structuredContent");
    expect(refsProjected.entries.every((e: Record<string, unknown>) => !("raw_text" in e))).toBe(true);
    expect((refs.structured!.entries as Array<{ raw_text: string }>)[0]!.raw_text).toContain("Simple online tracking");
  });

  it("the other tools still mirror structuredContent in full, and render is unchanged", async () => {
    for (const record of await callEach(meta, ids)) {
      expect(record.ok, record.name).toBe(true);
      if (record.name === "read_paper_pages" || record.name === "get_paper_references") continue;
      expectMirror(record);
      expect(textBlocks(record)).toHaveLength(1);
    }
    const render = await meta.call("render_paper_page", { paper_id: ids.get("english paper.pdf"), page: 1 });
    expect(render.blocks.map((b) => b.type)).toEqual(["image", "text"]);
    expectMirror(render);
  });

  it("errors stay text-only", async () => {
    const record = await meta.call("get_paper_structure", { paper_id: "p0000000000000000" });
    expectError(record, "unknown_paper_id");
  });
});

describe("older protocol versions", () => {
  it("a client on 2025-03-26 gets no structuredContent-aware mode: meta is not applied and the reason is on stderr", async () => {
    const old = await Wire.start({ ...work.env, X_LIT_CONTENT_MODE: "meta" }, "2025-03-26", "old-client");
    try {
      expect(old.negotiated).toBe("2025-03-26");
      const read = await old.call("read_paper_pages", { paper_id: ids.get("中文 样例 论文.pdf"), start_page: 2 });
      expect(read.ok).toBe(true);
      expectMirror(read);
      expect(read.structured!.content_mode).toBe("full");
      expect(old.stderr).toContain("X_LIT_CONTENT_MODE=meta is not applied");
    } finally {
      await old.close();
    }
  }, 60_000);

  it("full mode needs no minimum protocol: text alone carries the whole result", async () => {
    const old = await Wire.start(work.env, "2025-03-26", "old-client-full");
    try {
      const list = await old.call("list_papers", {});
      expect(list.ok).toBe(true);
      expectMirror(list);
      expect(old.stderr).not.toContain("not applied");
    } finally {
      await old.close();
    }
  }, 60_000);
});

describe("stdout purity", () => {
  it("carries only JSON-RPC lines; diagnostics go to stderr", () => {
    expect(wire.nonJsonStdout).toEqual([]);
    expect(wire.stderr).toMatch(/\[x-literature-mcp\] ready v\d+\.\d+\.\d+/);
    expect(wire.stderr).not.toContain("unexpected tool failure");
  });
});
