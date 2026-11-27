/**
 * Unit tests of the pure helpers: outline / section resolution, identifier
 * normalization, render hints, the user links file, the receipt ledger, cache-entry
 * validation and environment parsing.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { EXTRACT_VERSION, buildExtraction, configFromEnv, validateExtraction, type Extraction } from "../src/library.js";
import { buildOutline, resolveSection, sectionKey } from "../src/outline.js";
import { extractIdentifiers } from "../src/identifiers.js";
import { looksLikeFormula, looksLikeTable, renderHint } from "../src/hints.js";
import { loadLinks, relatedPapers } from "../src/links.js";
import { ReceiptLog } from "../src/receipts.js";

const ROOT = resolve(tmpdir(), "x-lit-units-root");

function extraction(overrides: Partial<Extraction> = {}): Extraction {
  const raw = {
    ok: true,
    workerVersion: "w4",
    pageCount: 3,
    metadataTitle: "",
    largestFontLine: "",
    toc: [] as Array<[number, string, number]>,
    headings: [{ page: 1, text: "1 引言", signal: "keyword" }],
    pages: [
      { page: 1, blocks: [{ text: "第一页 正文" }], imageCount: 0, twoColumn: false },
      { page: 2, blocks: [{ text: "第二页 正文" }], imageCount: 0, twoColumn: false },
      { page: 3, blocks: [{ text: "" }], imageCount: 1, twoColumn: false },
    ],
    isEncryptedFlag: false,
    notes: [],
    ...overrides,
  };
  return buildExtraction("a".repeat(64), raw as never);
}

describe("buildExtraction / validateExtraction", () => {
  it("hashes every page and the whole text, and a valid entry passes validation", () => {
    const ex = extraction();
    expect(ex.status).toBe("partial"); // page 3 has no text next to an image
    expect(ex.pages.map((p) => p.page)).toEqual([1, 2, 3]);
    expect(ex.pages[2]!.flags).toEqual(["empty_text"]);
    for (const page of ex.pages) expect(page.text_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(ex.text_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(validateExtraction(JSON.parse(JSON.stringify(ex)), ex.sha256)).toBeUndefined();
  });

  it("rejects entries of another version, another paper, or with damaged page text", () => {
    const ex = extraction();
    expect(validateExtraction({ ...ex, extractVersion: "x1-w3-r5.pt-v4n3" }, ex.sha256)).toContain("another version");
    expect(validateExtraction(ex, "b".repeat(64))).toContain("another version or paper");
    const damaged = JSON.parse(JSON.stringify(ex)) as Extraction;
    damaged.pages[0]!.text = "tampered";
    expect(validateExtraction(damaged, ex.sha256)).toContain("does not match its hash");
    const reordered = JSON.parse(JSON.stringify(ex)) as Extraction;
    reordered.pages.reverse();
    expect(validateExtraction(reordered, ex.sha256)).toContain("damaged");
    expect(validateExtraction({ ...ex, text_digest: "0".repeat(64) }, ex.sha256)).toContain("text digest");
  });
});

describe("outline", () => {
  const bookmarks = extraction({
    pageCount: 10,
    toc: [
      [1, "Introduction", 1],
      [1, "Method", 3],
      [2, "Motion Model", 3],
      [1, "Experiments", 6],
      [1, "References", 9],
    ],
    headings: [],
  });

  it("uses native bookmarks when there are at least two; page_end is an upper bound", () => {
    const outline = buildOutline(bookmarks);
    expect(outline.map((o) => `${o.title}@${o.page_start}-${o.page_end}:${o.level}:${o.confidence}`)).toEqual([
      "Introduction@1-3:1:high",
      "Method@3-6:1:high",
      "Motion Model@3-6:2:high",
      "Experiments@6-9:1:high",
      "References@9-10:1:high",
    ]);
    expect(outline[0]!.page_end_basis).toBe("next_heading_page");
    expect(outline.at(-1)!.page_end_basis).toBe("document_end");
  });

  it("falls back to inferred headings, labelled low confidence", () => {
    const outline = buildOutline(
      extraction({
        headings: [
          { page: 2, text: "2 方法", signal: "numbered+font" },
          { page: 1, text: "1 引言", signal: "keyword" },
          { page: 1, text: "1 引言", signal: "keyword" },
        ],
      }),
    );
    expect(outline.map((o) => `${o.title}@${o.page_start}-${o.page_end}:${o.source}:${o.confidence}`)).toEqual(["1 引言@1-2:inferred_heading:low", "2 方法@2-3:inferred_heading:low"]);
  });

  it("resolves sections by exact title, prefix or substring and refuses to guess between equals", () => {
    const outline = buildOutline(bookmarks);
    expect(resolveSection(outline, "Motion Model")).toMatchObject({ ok: true, how: "exact", entry: { page_start: 3, page_end: 6 } });
    expect(resolveSection(outline, " motion   model ")).toMatchObject({ ok: true, how: "exact" });
    expect(resolveSection(outline, "Exp")).toMatchObject({ ok: true, how: "prefix", entry: { title: "Experiments" } });
    expect(resolveSection(outline, "Experiments and results")).toMatchObject({ ok: true, how: "prefix", entry: { title: "Experiments" } });
    expect(resolveSection(outline, "odel")).toMatchObject({ ok: true, how: "contains" });
    expect(sectionKey("3. 实验")).toBe(sectionKey("3 实验"));
    const notFound = { ok: false, code: "section_not_found", total: 5, candidates: ["Introduction (page 1)", "Method (page 3)", "Motion Model (page 3)", "Experiments (page 6)", "References (page 9)"] };
    expect(resolveSection(outline, "Index")).toMatchObject(notFound);
    // one character is never a prefix or fragment ("e" would pick "Experiments" almost at random)
    expect(resolveSection(outline, "e")).toMatchObject(notFound);
    expect(resolveSection(outline, "o")).toMatchObject(notFound);
    expect(resolveSection(outline, "")).toMatchObject({ ok: false, code: "section_not_found" });
    // the pinned page does not exist
    expect(resolveSection(outline, "Introduction@4")).toMatchObject({ ok: false, code: "section_not_found", total: 5 });
    const twice = buildOutline(
      extraction({
        pageCount: 10,
        toc: [
          [1, "Introduction", 1],
          [1, "Discussion", 4],
          [1, "Introduction", 7],
        ],
      }),
    );
    expect(resolveSection(twice, "Introduction")).toMatchObject({ ok: false, code: "ambiguous_section", total: 2, candidates: ["Introduction (page 1)", "Introduction (page 7)"] });
    expect(resolveSection(twice, "Introduction@7")).toMatchObject({ ok: true, how: "exact", entry: { page_start: 7 } });
    const shared = buildOutline(
      extraction({
        pageCount: 10,
        toc: [
          [1, "Experiments", 3],
          [1, "Experimental Setup", 3],
        ],
      }),
    );
    expect(resolveSection(shared, "exper")).toMatchObject({ ok: false, code: "ambiguous_section", total: 2 });
    expect(resolveSection(shared, "Experimental")).toMatchObject({ ok: true, how: "prefix", entry: { title: "Experimental Setup" } });
  });
});

describe("identifiers", () => {
  it("normalizes DOI and arXiv ids only when the printed text contains them", () => {
    expect(extractIdentifiers('[1] A. Author, "Title," in Proc., 2016, pp. 1-5. doi: 10.1000/xyz.123.')).toEqual({
      doi: { value: "10.1000/xyz.123", url: "https://doi.org/10.1000/xyz.123" },
    });
    expect(extractIdentifiers("Journal, 2020. https://doi.org/10.1234/ABC.DEF")).toEqual({ doi: { value: "10.1234/abc.def", url: "https://doi.org/10.1234/abc.def" } });
    expect(extractIdentifiers('"Occlusion awareness," arXiv:2203.01383v2, 2022.')).toEqual({
      arxiv: { id: "2203.01383", version: 2, url: "https://arxiv.org/abs/2203.01383v2" },
    });
    expect(extractIdentifiers("An old-style preprint, arXiv:cs/0112017, 2001.").arxiv).toEqual({ id: "cs/0112017", version: null, url: "https://arxiv.org/abs/cs/0112017" });
    // spacing and punctuation around a complete identifier are normalized
    expect(extractIdentifiers("In Editor (Ed.), Book, 2021, doi: 10. 1109/TITS.2019.289907.;")).toEqual({ doi: { value: "10.1109/tits.2019.289907", url: "https://doi.org/10.1109/tits.2019.289907" } });
    // what normally follows a DOI (the next reference, a note in brackets, a closing bracket)
    expect(extractIdentifiers("Journal, 2020, doi:10.1109/TITS.2019.289907.\n[13] X. Yang,")).toEqual({ doi: { value: "10.1109/tits.2019.289907", url: "https://doi.org/10.1109/tits.2019.289907" } });
    expect(extractIdentifiers("Journal, 2020. https://doi.org/10.3390/s20123040 (accessed on 5 June 2020).")).toEqual({ doi: { value: "10.3390/s20123040", url: "https://doi.org/10.3390/s20123040" } });
    expect(extractIdentifiers('[7] S. Someone, "A chapter," in Book, 2021, pp. 10-20 (doi:10.1007/978-3-030-58589-1_5).')).toEqual({ doi: { value: "10.1007/978-3-030-58589-1_5", url: "https://doi.org/10.1007/978-3-030-58589-1_5" } });
    expect(extractIdentifiers("Preprint, arXiv 2203.01383 (v3).").arxiv).toEqual({ id: "2203.01383", version: null, url: "https://arxiv.org/abs/2203.01383" });
    expect(extractIdentifiers("https://arxiv.org/pdf/2203.01383v2.pdf").arxiv).toEqual({ id: "2203.01383", version: 2, url: "https://arxiv.org/abs/2203.01383v2" });
  });

  it("never repairs an identifier across a line break or invents one", () => {
    expect(extractIdentifiers('[5] F. Plain, "No identifier at all," Workshop, 2019.')).toEqual({});
    expect(extractIdentifiers("arXiv posting 2003.01383 style numbers without a marker.")).toEqual({});
    // a DOI cut by a line break: the hyphen may or may not belong to it, so nothing is reported
    expect(extractIdentifiers("Journal, 2020, doi:10.1016/j.trb.2020.02-\n003, pp. 1-9.")).toEqual({});
    expect(extractIdentifiers("Journal, 2020, doi:10.1109/\nTITS.2019.289907.")).toEqual({});
    // a DOI followed by a letter or digit after a space may have been split by the text layer
    expect(extractIdentifiers("Journal, 2020, doi: 10.1109/TITS. 2019.289907.")).toEqual({});
    expect(extractIdentifiers("Journal, 2020, doi:10.1109/TITS.2019. 289907.")).toEqual({});
    expect(extractIdentifiers("Journal, 2020, doi:10.1109/TITS.\n2019.289907.")).toEqual({});
    // an arXiv id cut by a line break does not have its fixed shape any more
    expect(extractIdentifiers("Preprint arXiv:2203.\n01383, 2022.")).toEqual({});
    // what follows on the next line is never glued to the identifier
    expect(extractIdentifiers("Preprint, arXiv:2203.01383v2\n2022.")).toEqual({ arxiv: { id: "2203.01383", version: 2, url: "https://arxiv.org/abs/2203.01383v2" } });
    expect(extractIdentifiers("Paper, arXiv:2203.01383\n2022.")).toEqual({ arxiv: { id: "2203.01383", version: null, url: "https://arxiv.org/abs/2203.01383" } });
    // a bare string in DOI grammar is reported as printed (syntactic candidate, not a lookup)
    expect(extractIdentifiers("see page 10.1234/5.")).toEqual({ doi: { value: "10.1234/5", url: "https://doi.org/10.1234/5" } });
  });
});

describe("render hints", () => {
  it("flags pages whose text layer should be checked on the rendered page", () => {
    expect(renderHint({ text: "plain text about tracking", flags: [] })).toBeNull();
    expect(renderHint({ text: "", flags: ["empty_text"] })).toMatchObject({ reasons: ["empty_text"] });
    expect(renderHint({ text: "x", flags: ["low_text", "two_column_layout"] })?.reasons).toEqual(["low_text", "two_column_layout"]);
    expect(renderHint({ text: "a b � c d", flags: ["garbled_text"] })?.reasons).toEqual(["garbled_text"]);
    expect(renderHint({ text: "状态方程：x(k+1) = F x(k) + Γ ω(k)，代价 J = ∑ α ≤ ε ≈ 0.5，其中 θ ∈ [0, 2π]。", flags: [] })?.reasons).toEqual(["formula_symbols"]);
    expect(renderHint({ text: "Sequence      MOTA      IDF1      IDs\nrainy-day     74.2      68.9      121\nnight-01      71.5      66.0      143\ncrowd-17      69.8      64.1      187", flags: [] })?.reasons).toEqual(["table_like"]);
    expect(renderHint({ text: "状态预测采用匀速模型 x(k+1) = F x(k) + w(k)。在合成数据集上 MOTA 达到 75.6。", flags: [] })).toBeNull();
    expect(looksLikeFormula("x = 1")).toBe(false);
    expect(looksLikeTable("a  b\nc  d")).toBe(false);
  });
});

describe("user links file", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "x-lit-links-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const file = () => join(dir, "links.json");
  const write = (content: string) => writeFileSync(file(), content, "utf8");

  it("is disabled unless X_LIT_LINKS_FILE points at it", async () => {
    expect(await loadLinks(undefined)).toEqual({ state: { status: "disabled" }, links: [] });
  });

  it("reads explicit main/supplement links and reports malformed entries instead of guessing", async () => {
    write(
      JSON.stringify({
        version: 1,
        links: [
          { main: "p1111111111111111", supplement: "p2222222222222222", note: "appendix" },
          { main: "bad", supplement: "p2222222222222222" },
          { main: "p3333333333333333", supplement: "p3333333333333333" },
        ],
      }),
    );
    const loaded = await loadLinks(file());
    expect(loaded.links).toEqual([{ main: "p1111111111111111", supplement: "p2222222222222222", note: "appendix" }]);
    expect(loaded.state).toMatchObject({ status: "ok" });
    expect((loaded.state as { warnings: string[] }).warnings).toEqual([
      'links[1]: "main" and "supplement" must be paper_ids (p + 16 hex chars); entry ignored',
      "links[2]: a paper cannot be its own supplement; entry ignored",
    ]);
    write(JSON.stringify({ version: 1, links: [{ main: "p1111111111111111", supplement: "p2222222222222222", note: 5 }] }));
    const noteIgnored = await loadLinks(file());
    expect(noteIgnored.links).toEqual([{ main: "p1111111111111111", supplement: "p2222222222222222" }]);
    expect((noteIgnored.state as { warnings: string[] }).warnings).toEqual(['links[0]: "note" must be a string; note ignored']);
    const known = new Set(["p1111111111111111", "p2222222222222222"]);
    const paper = { paperId: "p1111111111111111", sha256: "", paths: [], size: 0 };
    const supplement = { paperId: "p2222222222222222", sha256: "", paths: [], size: 0 };
    expect(relatedPapers(loaded.links, paper, (id) => (known.has(id) ? paper : undefined))).toEqual([
      { paper_id: "p2222222222222222", relation: "supplement", declared_by: "user_links_file", note: "appendix" },
    ]);
    expect(relatedPapers(loaded.links, supplement, (id) => (known.has(id) ? paper : undefined))[0]).toMatchObject({ paper_id: "p1111111111111111", relation: "main_paper" });
    // the other end is not in the index: nothing is reported rather than a dangling id
    expect(relatedPapers(loaded.links, paper, () => undefined)).toEqual([]);
  });

  it("reports unreadable or malformed files instead of silently ignoring them", async () => {
    expect(await loadLinks(join(dir, "missing.json"))).toMatchObject({ state: { status: "error", message: expect.stringContaining("cannot be read") } });
    write("{not json");
    expect(await loadLinks(file())).toMatchObject({ state: { status: "error", message: expect.stringContaining("not valid JSON") } });
    write(JSON.stringify({ links: [] }));
    expect(await loadLinks(file())).toMatchObject({ state: { status: "error", message: expect.stringContaining("version") } });
    write("[]");
    expect(await loadLinks(file())).toMatchObject({ state: { status: "error" } });
  });
});

describe("receipt ledger", () => {
  const dir = mkdtempSync(join(tmpdir(), "x-lit-receipts-"));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("records what was delivered (no text, no paths) and derives delivery coverage", async () => {
    const file = join(dir, "receipts.jsonl");
    const log = ReceiptLog.create(file);
    log.record({ tool: "read_paper_pages", paper_id: "paaaaaaaaaaaaaaaa", sha256_prefix: "a".repeat(12), pages: [{ page: 1, from: 0, to: 500, page_chars: 812 }], complete: false });
    log.record({ tool: "read_paper_pages", paper_id: "paaaaaaaaaaaaaaaa", sha256_prefix: "a".repeat(12), pages: [{ page: 1, from: 500, to: 812, page_chars: 812 }, { page: 2, from: 0, to: 300, page_chars: 300 }], complete: true });
    log.record({ tool: "render_paper_page", paper_id: "paaaaaaaaaaaaaaaa", sha256_prefix: "a".repeat(12), page: 5, scale: 1.5 });
    // appends are asynchronous: wait until the three lines are on disk
    let raw = "";
    for (let i = 0; i < 100 && raw.trim().split("\n").length < 3; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
      raw = readFileSync(file, "utf8");
    }
    // the appends may land in any order
    const lines = raw
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toHaveLength(3);
    const rendered = lines.filter((l) => l.tool === "render_paper_page");
    const read = lines.filter((l) => l.tool === "read_paper_pages");
    expect(rendered).toHaveLength(1);
    expect(read).toHaveLength(2);
    expect(Object.keys(rendered[0]!).sort()).toEqual(["page", "paper_id", "scale", "session", "sha256_prefix", "tool", "ts"]);
    for (const entry of read) expect(Object.keys(entry).sort()).toEqual(["complete", "pages", "paper_id", "session", "sha256_prefix", "tool", "ts"]);
    expect(rendered[0]).toMatchObject({ paper_id: "paaaaaaaaaaaaaaaa", sha256_prefix: "a".repeat(12), page: 5, scale: 1.5, session: expect.any(String), ts: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) });
    expect(read.map((l) => l.complete).sort()).toEqual([false, true]);
    expect(read.map((l) => l.pages).sort()).toEqual([
      [{ page: 1, from: 0, to: 500, page_chars: 812 }],
      [
        { page: 1, from: 500, to: 812, page_chars: 812 },
        { page: 2, from: 0, to: 300, page_chars: 300 },
      ],
    ]);
    for (const entry of lines) expect(JSON.stringify(entry)).not.toContain(dir);
    // a ledger that cannot be written is reported once and does not throw
    const broken = ReceiptLog.create(join(dir, "no-such-dir", "x", "receipts.jsonl"));
    broken.record({ tool: "render_paper_page", paper_id: "paaaaaaaaaaaaaaaa", sha256_prefix: "a".repeat(12), page: 2, scale: 1 });
    await new Promise((r) => setTimeout(r, 100));
    expect(await broken.coverage("paaaaaaaaaaaaaaaa", [1])).toMatchObject({ recorded_calls: 0, ratio: 0 });
    const coverage = await log.coverage("paaaaaaaaaaaaaaaa", [1, 2, 3]);
    expect(coverage).toMatchObject({ basis: "local_delivery_ledger", text_pages: 3, fully_delivered: [1, 2], partially_delivered: [], not_delivered: [3], rendered: [5], ratio: expect.closeTo(0.667, 3), recorded_calls: 3 });
    expect(await log.coverage("pbbbbbbbbbbbbbbbb", [1])).toMatchObject({ fully_delivered: [], ratio: 0 });
    // a torn last line is ignored
    writeFileSync(file, `${raw}{"tool":"read_paper_pa`, "utf8");
    expect((await log.coverage("paaaaaaaaaaaaaaaa", [1, 2, 3])).recorded_calls).toBe(3);
  });
});

describe("configFromEnv", () => {
  it("reads X_LIT_* variables and defaults", () => {
    const config = configFromEnv({ X_LIT_PDF_ROOT: ROOT, X_LIT_CACHE_DIR: join(ROOT, "c"), X_LIT_PYTHON: "py-x" });
    expect(config).toMatchObject({ pdfRoot: ROOT, cacheDir: join(ROOT, "c"), python: "py-x", contentMode: "full", maxFiles: 5000, receipts: false });
    expect(config.receiptsFile).toBe(join(ROOT, "c", "receipts", "receipts.jsonl"));
    expect(configFromEnv({ X_LIT_PDF_ROOT: ROOT }).cacheDir).toBe(resolve(join(tmpdir(), "x-literature-mcp-cache")));
    expect(configFromEnv({ X_LIT_PDF_ROOT: ROOT, X_LIT_CONTENT_MODE: "META", X_LIT_RECEIPTS: "1", X_LIT_MAX_FILES: "12", X_LIT_LINKS_FILE: join(ROOT, "l.json") })).toMatchObject({
      contentMode: "meta",
      receipts: true,
      maxFiles: 12,
      linksFile: join(ROOT, "l.json"),
    });
  });

  it("no longer reads MOT_LIT_*: the error names the variable to rename", () => {
    expect(() => configFromEnv({ MOT_LIT_PDF_ROOT: ROOT })).toThrow("MOT_LIT_PDF_ROOT");
    expect(() => configFromEnv({ X_LIT_PDF_ROOT: ROOT, MOT_LIT_PDF_ROOT: join(ROOT, "other") })).not.toThrow();
    expect(configFromEnv({ X_LIT_PDF_ROOT: ROOT, MOT_LIT_PYTHON: "py-legacy" }).python).toBe(process.platform === "win32" ? "python" : "python3");
  });

  it("rejects bad values explicitly", () => {
    expect(() => configFromEnv({})).toThrow("X_LIT_PDF_ROOT is not set");
    expect(() => configFromEnv({ X_LIT_PDF_ROOT: "relative/dir" })).toThrow("X_LIT_PDF_ROOT must be an absolute path");
    expect(() => configFromEnv({ X_LIT_PDF_ROOT: ROOT, X_LIT_CONTENT_MODE: "compact" })).toThrow("X_LIT_CONTENT_MODE");
    expect(() => configFromEnv({ X_LIT_PDF_ROOT: ROOT, X_LIT_MAX_FILES: "0" })).toThrow("X_LIT_MAX_FILES");
    expect(() => configFromEnv({ X_LIT_PDF_ROOT: ROOT, X_LIT_RECEIPTS: "maybe" })).toThrow("X_LIT_RECEIPTS");
    expect(() => configFromEnv({ X_LIT_PDF_ROOT: ROOT, X_LIT_LINKS_FILE: "links.json" })).toThrow("X_LIT_LINKS_FILE");
  });
});

export { EXTRACT_VERSION };
