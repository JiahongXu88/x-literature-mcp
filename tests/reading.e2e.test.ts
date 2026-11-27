/**
 * Close reading on the extended fixtures (synthetic PDFs generated at test time),
 * through the real server over stdio: exact continuation and reassembly, long pages,
 * special characters, two-column / scanned / damaged pages, abnormal PDFs, section
 * reads, cursors bound to the source version, reference identifiers, the search gold
 * set, and the optional local ledger / links file.
 */

import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { EXTRACT_VERSION } from "../src/library.js";
import { Wire, expectError, expectOk, filesBelow, makeWork, paperIds, readAll, readWhole, removeWork, sha256, textOf, type CallRecord, type Work } from "./helpers/wire.js";

let work: Work;
let wire: Wire;
let ids: Map<string, string>;
const id = (path: string): string => {
  const found = ids.get(path);
  if (found === undefined) throw new Error(`fixture not indexed: ${path}`);
  return found;
};
const GOLD = "extended/gold tracking paper.pdf";
const ZH = "中文 样例 论文.pdf";

/** papers whose text can be read (path, page count) */
const READABLE: Array<[string, number]> = [
  [ZH, 4],
  ["english paper.pdf", 2],
  ["blank.pdf", 1],
  [GOLD, 5],
  ["extended/two column paper.pdf", 2],
  ["extended/scanned page paper.pdf", 2],
  ["extended/overlong page.pdf", 2],
  ["extended/truncated.pdf", 2],
  ["extended/UPPER.PDF", 2],
  ["extended/twelve pages paper.pdf", 12],
];

type PageOut = { page: number; text: string; chars_returned: number; page_chars: number; from_offset: number; to_offset: number; truncated: boolean; flags: string[]; text_sha256_16: string; render_hint: { reasons: string[]; advice: string } | null };
type ReadOut = { pages: PageOut[]; next: Record<string, unknown> | null; next_note: string; complete: boolean; truncated: boolean; returned: { pages: number[]; chars: number }; notes?: string[]; section: Record<string, unknown> | null; source_version: { sha256: string; text_sha256_16: string } };

const read = async (args: Record<string, unknown>): Promise<ReadOut> => textOf(await wire.call("read_paper_pages", args)) as ReadOut;

beforeAll(async () => {
  work = makeWork("x-lit-reading-", ["base", "extended"]);
  wire = await Wire.start(work.env);
  ids = await paperIds(wire);
}, 120_000);

afterAll(async () => {
  await wire?.close();
  removeWork(work);
});

describe("library scope", () => {
  it("lists every fixture once, duplicates folded, statuses honest", async () => {
    expect([...ids.keys()].sort()).toEqual(
      READABLE.map(([path]) => path)
        .concat(["broken.pdf", "encrypted.pdf", "extended/nopages.pdf"])
        .sort(),
    );
    const list = textOf(await wire.call("list_papers", {}));
    expect(list).toMatchObject({ total: 13, returned: 13, next_offset: null });
    const byPath = (path: string) => list.papers.find((p: { path: string }) => p.path === path);
    expect(byPath("english paper.pdf")).toMatchObject({ duplicate_paths: ["sub/copy of english.pdf"], parse_status: "ok" });
    expect(byPath("english paper.pdf").sha256_prefix).toBe(byPath("english paper.pdf").paper_id.slice(1, 13));
    // the same text saved as a second file is another PDF (other bytes): indexed on its own, never merged by name
    expect(byPath("extended/UPPER.PDF")).toMatchObject({ duplicate_paths: [], parse_status: "ok", page_count: 2 });
    expect(byPath("extended/truncated.pdf")).toMatchObject({ parse_status: "partial", page_count: 2 });
    expect(byPath("blank.pdf")).toMatchObject({ parse_status: "partial", pages_needing_visual_review: [1] });
    expect(byPath("extended/scanned page paper.pdf")).toMatchObject({ parse_status: "partial", pages_needing_visual_review: [2] });
    expect(list.scope).toMatchObject({
      corpus: "local_pdf_text_layer",
      library: { files: 14, unique_papers: 13, duplicates: 1, ok: 7, partial: 3, failed: 3, error: 0, not_indexed: 0 },
      index: { generation: 1, stale: false, extract_version: EXTRACT_VERSION },
    });
    for (const paper of list.papers) expect(JSON.stringify(paper), paper.path).not.toContain("马氏距离");
  });
});

describe("continuation and reassembly", () => {
  it("following `next` re-joins every page exactly, whatever the chunk size; page hashes prove completeness", async () => {
    for (const [path, pageCount] of READABLE) {
      const paperId = id(path);
      const reference = await readAll(wire, paperId, 1); // default budget: the fewest calls
      expect(reference.pages.size, path).toBe(pageCount);
      expect([...reference.pages.keys()], path).toEqual(Array.from({ length: pageCount }, (_, i) => i + 1));
      for (const budget of [600, 500, 7_000]) {
        const joined = await readAll(wire, paperId, 1, budget);
        expect(joined.versions.size, path).toBe(1);
        expect(joined.versions, path).toEqual(reference.versions);
        expect([...joined.pages.keys()], path).toEqual([...reference.pages.keys()]);
        for (const [page, text] of reference.pages) expect(joined.pages.get(page), `${path} page ${page} (budget ${budget})`).toBe(text);
      }
      // every page text hashes to what the tool reports for that page
      const record = await wire.call("read_paper_pages", { paper_id: paperId, start_page: 1, max_chars: 60_000 });
      expectOk(record);
      for (const piece of record.structured!.pages as PageOut[]) {
        expect(piece.text_sha256_16, `${path} page ${piece.page}`).toBe(sha256(reference.pages.get(piece.page)!).slice(0, 16));
        expect(piece.page_chars).toBe(reference.pages.get(piece.page)!.length);
        expect(piece.chars_returned).toBe(piece.text.length);
      }
    }
  });

  it("a cut page continues at next.char_offset: nothing is skipped, repeated or reordered, and the budget travels with the cursor", async () => {
    const paperId = id(ZH);
    const whole = await readWhole(wire, paperId, 1, 4);
    let received = "";
    let calls = 0;
    let next: Record<string, unknown> | null = null;
    let previous: PageOut | undefined;
    for (;;) {
      const result = await read(next === null ? { paper_id: paperId, start_page: 1, end_page: 4, max_chars: 500 } : { paper_id: paperId, cursor: next });
      calls += 1;
      expect(result.pages.length, `call ${calls}`).toBeGreaterThan(0);
      expect(result.returned.chars, `call ${calls}`).toBeGreaterThan(0);
      expect(result.returned.chars, `call ${calls}`).toBeLessThanOrEqual(500);
      for (const piece of result.pages) {
        expect(piece.to_offset - piece.from_offset, `call ${calls} page ${piece.page}`).toBe(piece.text.length);
        if (previous !== undefined && piece.page === previous.page) expect(piece.from_offset).toBe(previous.to_offset);
        else expect(piece.from_offset).toBe(0);
        expect(piece.truncated).toBe(result.next !== null && result.next.start_page === piece.page);
        received += piece.text;
        previous = piece;
      }
      expect(result.truncated).toBe(!result.complete);
      if (result.next === null) {
        expect(result.complete).toBe(true);
        expect(result.next_note).toBe("end of requested range");
        break;
      }
      expect(result.complete).toBe(false);
      expect(result.next_note).toContain("not finished");
      expect(result.next, `call ${calls}`).toMatchObject({ start_page: previous!.page, char_offset: previous!.to_offset, end_page: 4, max_chars: 500, version: expect.stringMatching(/^[0-9a-f]{16}$/) });
      next = result.next;
      expect(calls).toBeLessThan(50);
    }
    expect(calls).toBe(Math.ceil(whole.reduce((n, p) => n + p.text.length, 0) / 500));
    expect(received).toBe(whole.map((p) => p.text).join(""));
  });

  it("the per-call page cap and the character budget are handled separately", async () => {
    const twelve = id("extended/twelve pages paper.pdf");
    const first = await read({ paper_id: twelve, start_page: 1, end_page: 12 });
    expect(first.pages.map((p) => p.page)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(first).toMatchObject({ complete: false, truncated: true, next: { start_page: 11, char_offset: 0, end_page: 12, version: expect.any(String) } });
    expect(first.next!.max_chars).toBeUndefined();
    expect(first.pages.every((p) => !p.truncated)).toBe(true);
    expect(first.notes?.join(" ")).toContain("at most 10 pages per call");
    const second = await read({ paper_id: twelve, cursor: first.next });
    expect(second.pages.map((p) => p.page)).toEqual([11, 12]);
    expect(second).toMatchObject({ complete: true, truncated: false, next: null, next_note: "end of requested range" });
    expect(second.pages.map((p) => p.text)).toEqual((await readWhole(wire, twelve, 11, 12)).map((p) => p.text));

    const zh = id(ZH);
    // budget cut inside a range: `next` says the range is unfinished and carries end_page
    const cut = await read({ paper_id: zh, start_page: 1, end_page: 3, max_chars: 500 });
    const last = cut.pages.at(-1)!;
    expect(cut).toMatchObject({ complete: false, truncated: true, next: { start_page: last.page, char_offset: last.to_offset, end_page: 3, max_chars: 500 } });
    expect(cut.next_note).toContain("not finished");
    // a complete range: `next` only points at the following page and carries no end_page
    const two = await read({ paper_id: zh, start_page: 1, end_page: 2 });
    expect(two).toMatchObject({ complete: true, truncated: false, next: { start_page: 3, char_offset: 0 } });
    expect(two.next!.end_page).toBeUndefined();
    expect(two.next!.max_chars).toBeUndefined();
    expect(two.next_note).toContain("read on");
    // following it keeps walking on through the document
    const third = await read({ paper_id: zh, cursor: two.next });
    expect(third.pages.map((p) => p.page)).toEqual([3]);
    expect(third).toMatchObject({ complete: true, next: { start_page: 4, char_offset: 0 } });
    expect(await read({ paper_id: zh, start_page: 4 })).toMatchObject({ complete: true, next: null, next_note: "end of document" });
    // an explicit max_chars overrides the one carried by a cursor
    const explicit = await read({ paper_id: id(GOLD), start_page: 1, end_page: 5, max_chars: 500 });
    expect(explicit.next!.max_chars).toBe(500);
    const bigger = await read({ paper_id: id(GOLD), cursor: explicit.next, max_chars: 60_000 });
    expect(bigger).toMatchObject({ complete: true, next: null });
    expect(bigger.pages.map((p) => p.page)).toEqual([2, 3, 4, 5]);
  });
});

describe("difficult pages", () => {
  it("one very long page (≈60k characters) is delivered completely over several calls", async () => {
    const paperId = id("extended/overlong page.pdf");
    const first = await read({ paper_id: paperId, start_page: 1 });
    expect(first).toMatchObject({ complete: false, truncated: true, next: { start_page: 1, char_offset: 12_000 } });
    expect(first.pages[0]).toMatchObject({ page: 1, from_offset: 0, to_offset: 12_000, truncated: true, page_chars: expect.any(Number) });
    expect(first.pages[0]!.page_chars).toBeGreaterThan(59_000);
    const joined = await readAll(wire, paperId, 1);
    const text = joined.pages.get(1)!;
    expect(text.length).toBe(first.pages[0]!.page_chars);
    expect(text).toContain('a backslash \\ and a tab');
    expect(text).toContain(`"quoted 'text'`);
    expect(text).toContain("“引号”");
    expect(text).toContain("Ｆｕｌｌ－ｗｉｄｔｈ");
    expect(joined.pages.get(2)).toContain("The end of the overlong synthetic paper.");
    expect(joined.calls).toBeGreaterThanOrEqual(6);
    // the text channel and structuredContent carry identical bytes through all the escaping
    const record = await wire.call("read_paper_pages", { paper_id: paperId, start_page: 1, max_chars: 60_000 });
    expectOk(record);
    const viaText = (JSON.parse(record.blocks[0]!.text!) as { pages: Array<{ text: string }> }).pages[0]!.text;
    expect(viaText).toBe((record.structured!.pages as Array<{ text: string }>)[0]!.text);
    expect(viaText.length).toBe(60_000); // the per-call maximum, i.e. still cut
  });

  it("two-column pages are flagged, warned about and returned in block order", async () => {
    const paperId = id("extended/two column paper.pdf");
    const structure = textOf(await wire.call("get_paper_structure", { paper_id: paperId }));
    expect(structure.pages.map((p: { flags: string[] }) => p.flags)).toEqual([["two_column_layout"], ["two_column_layout"]]);
    expect(structure.reading_order_warning).toContain("render_paper_page");
    expect(structure.pages_needing_visual_review).toEqual([]); // text exists; only its order is uncertain
    expect(structure.parse_status).toBe("ok");
    const result = await read({ paper_id: paperId, start_page: 1, end_page: 2 });
    for (const page of result.pages) {
      const flat = page.text.replace(/\s+/g, " ");
      expect(page.flags).toEqual(["two_column_layout"]);
      expect(page.render_hint).toMatchObject({ reasons: ["two_column_layout"], advice: expect.stringContaining("render_paper_page") });
      expect(page.text.indexOf("Left column line 00")).toBeLessThan(page.text.indexOf("Right column line 00"));
      expect(flat).toContain("occlusion handling in synthetic scenes keeps tracks alive.");
      expect(flat).toContain("a Kalman filter predicts motion for data association.");
    }
  });

  it("a scanned page (no text layer) is empty text with a render hint, never silently skipped", async () => {
    const paperId = id("extended/scanned page paper.pdf");
    const structure = textOf(await wire.call("get_paper_structure", { paper_id: paperId }));
    expect(structure).toMatchObject({ parse_status: "partial", pages_needing_visual_review: [2] });
    const result = await read({ paper_id: paperId, start_page: 1, end_page: 2 });
    expect(result.pages).toHaveLength(2);
    expect(result.pages[0]).toMatchObject({ page: 1, truncated: false, flags: [], render_hint: null });
    expect(result.pages[1]).toMatchObject({ page: 2, text: "", chars_returned: 0, page_chars: 0, truncated: false, flags: ["empty_text"], render_hint: { reasons: ["empty_text"], advice: expect.stringContaining("render_paper_page") } });
    expect(result).toMatchObject({ complete: true, next: null });
    const rendered = await wire.call("render_paper_page", { paper_id: paperId, page: 2, scale: 1 });
    expect(rendered.blocks.find((b) => b.type === "image")).toBeDefined();
    expect(rendered.structured).toMatchObject({ page: 2, page_count: 2, page_flags: ["empty_text"], render_hint: { reasons: ["empty_text"] }, source_sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    // an empty page behaves the same way
    const blank = await read({ paper_id: id("blank.pdf"), start_page: 1 });
    expect(blank.pages[0]).toMatchObject({ text: "", flags: ["empty_text"], render_hint: { reasons: ["empty_text"] } });
    expect(blank).toMatchObject({ complete: true, next: null });
  });

  it("formula and table lines carry a hint; the rendered page names the exact source", async () => {
    const paperId = id(GOLD);
    const result = await read({ paper_id: paperId, start_page: 3, end_page: 4 });
    expect(result.pages[0]!.render_hint).toMatchObject({ reasons: ["formula_symbols"], advice: expect.stringContaining("render_paper_page") });
    expect(result.pages[1]!.render_hint).toMatchObject({ reasons: ["table_like"] });
    expect(result.pages[0]!.text).toContain("遮挡情况下外观特征不可靠");
    expect((await read({ paper_id: paperId, start_page: 1 })).pages[0]!.render_hint).toBeNull();
    const source = (textOf(await wire.call("get_paper_structure", { paper_id: paperId })).source_version as { sha256: string }).sha256;
    expect(source).toBe(paperId.slice(1) + source.slice(16));
    const rendered = await wire.call("render_paper_page", { paper_id: paperId, page: 4, scale: 0.5 });
    expect(rendered.structured).toMatchObject({ paper_id: paperId, page: 4, page_count: 5, source_sha256: source, render_hint: { reasons: ["table_like"] } });
    expect(rendered.structured!.width).toBeGreaterThan(100);
    expect(rendered.structured!.pdf_repaired).toBeUndefined();
  });

  it("a truncated download that still opens is reported as partial, not as complete", async () => {
    const paperId = id("extended/truncated.pdf");
    const structure = textOf(await wire.call("get_paper_structure", { paper_id: paperId }));
    expect(structure).toMatchObject({ parse_status: "partial", pdf_repaired: true, page_count: 2 });
    expect(structure.notes.join(" ")).toContain("pdf_repaired");
    expect(structure.notes.join(" ")).toContain("render_paper_page");
    const list = textOf(await wire.call("list_papers", {}));
    expect(list.papers.find((p: { path: string }) => p.path === "extended/truncated.pdf").parse_status).toBe("partial");
    // the intact twin shows what the damaged file lost (242 characters on page 2 against 68)
    const damaged = await readWhole(wire, paperId, 2, 2);
    const intact = await readWhole(wire, id("extended/UPPER.PDF"), 2, 2);
    expect(damaged[0]!.text.length).toBeLessThan(intact[0]!.text.length);
    expect(damaged[0]!.text_sha256_16).not.toBe(intact[0]!.text_sha256_16);
    const result = await read({ paper_id: paperId, start_page: 2 });
    expect(result.notes?.join(" ")).toContain("pdf_repaired");
    const rendered = await wire.call("render_paper_page", { paper_id: paperId, page: 2, scale: 0.5 });
    expect(rendered.structured).toMatchObject({ pdf_repaired: true, page: 2 });
  });

  it("abnormal PDFs fail with their own reason and are reported, never hidden", async () => {
    const cases: Array<[string, string]> = [
      ["extended/nopages.pdf", "empty"],
      ["encrypted.pdf", "encrypted"],
      ["broken.pdf", "open_failed"],
    ];
    for (const [path, code] of cases) {
      expectError(await wire.call("read_paper_pages", { paper_id: id(path), start_page: 1 }), code);
      expectError(await wire.call("get_paper_structure", { paper_id: id(path) }), code);
      // a search restricted to an unreadable paper does not fail: it reports the paper as unavailable
      const scoped = textOf(await wire.call("search_papers", { query: "tracking", paper_ids: [id(path)] }));
      expect(scoped, path).toMatchObject({ status: "no_hits", papers_searched: 0, papers_unavailable: [id(path)], papers_unavailable_detail: [{ paper_id: id(path), code }] });
    }
    const list = textOf(await wire.call("list_papers", {}));
    for (const [path] of cases) expect(list.papers.find((p: { path: string }) => p.path === path), path).toMatchObject({ parse_status: "failed" });
    const search = textOf(await wire.call("search_papers", { query: "tracking" }));
    expect(search).toMatchObject({ papers_searched: 10 });
    expect(search.papers_unavailable).toHaveLength(3);
    expect(search.papers_unavailable_detail.map((u: { code: string }) => u.code).sort()).toEqual(["empty", "encrypted", "open_failed"]);
  });
});

describe("section reading", () => {
  const gold = () => id(GOLD);

  it("the outline comes from native bookmarks and states how sure each page range is", async () => {
    const structure = textOf(await wire.call("get_paper_structure", { paper_id: gold() }));
    expect(structure.outline.map((o: Record<string, unknown>) => [o.title, o.level, o.page_start, o.page_end, o.source, o.confidence])).toEqual([
      ["Introduction", 1, 1, 2, "pdf_bookmark", "high"],
      ["Related Work", 1, 2, 2, "pdf_bookmark", "high"],
      ["Problem Definition", 1, 2, 3, "pdf_bookmark", "high"],
      ["Method", 1, 3, 4, "pdf_bookmark", "high"],
      ["Motion Model", 2, 3, 4, "pdf_bookmark", "high"],
      ["Experiments", 1, 4, 4, "pdf_bookmark", "high"],
      ["Conclusion", 1, 4, 5, "pdf_bookmark", "high"],
      ["References", 1, 5, 5, "pdf_bookmark", "high"],
    ]);
    expect(structure.bookmarks).toHaveLength(8);
    expect(structure.sections).toEqual([]);
    expect(structure.references).toMatchObject({ status: "found", entries: 5, heading: { page: 5 } });
    expect(structure.outline.every((o: { index: number }, i: number) => o.index === i)).toBe(true);
    // without bookmarks: inferred headings, each marked as a guess
    const zh = textOf(await wire.call("get_paper_structure", { paper_id: id(ZH) }));
    expect(zh.outline.map((o: { title: string; page_start: number; source: string; confidence: string }) => [o.title, o.page_start, o.source, o.confidence])).toEqual([
      ["摘要", 1, "inferred_heading", "low"],
      ["1 引言", 1, "inferred_heading", "low"],
      ["2 方法", 2, "inferred_heading", "low"],
      ["3 实验", 2, "inferred_heading", "low"],
      ["4 结论", 3, "inferred_heading", "low"],
      ["参考文献", 3, "inferred_heading", "low"],
    ]);
    expect(zh.bookmarks).toEqual([]);
    expect(zh.sections).toHaveLength(6);
  });

  it("reads a section by title, prefix or fragment and stops at its (upper-bound) end page", async () => {
    const expected: Array<[string, number[], string]> = [
      ["Introduction", [1, 2], "exact"],
      ["method", [3, 4], "exact"],
      ["Exp", [4], "prefix"],
      ["Related", [2], "prefix"],
      ["Problem", [2, 3], "prefix"],
      ["References", [5], "exact"],
    ];
    for (const [section, pages, how] of expected) {
      const result = await read({ paper_id: gold(), section });
      expect(result.pages.map((p) => p.page), section).toEqual(pages);
      expect(result.section, section).toMatchObject({ requested: section, matched_how: how, source: "pdf_bookmark", confidence: "high", page_start: pages[0], page_end: pages.at(-1), page_end_basis: pages.at(-1) === 5 ? "document_end" : "next_heading_page" });
      expect(result, section).toMatchObject({ complete: true, truncated: false, next: null, next_note: "end of requested range" });
      expect(result.pages.every((p) => !p.truncated)).toBe(true);
    }
    const method = await read({ paper_id: gold(), section: "Method" });
    expect(method.pages[0]!.text).toContain("track reactivation");
    expect(method.section).toMatchObject({ title: "Method", outline_index: 3 });
  });

  it("a long section continues inside its range only, and says why its end page is an upper bound", async () => {
    const seen: number[] = [];
    let calls = 0;
    let next: Record<string, unknown> | null = null;
    for (;;) {
      const result = await read(next === null ? { paper_id: gold(), section: "Introduction", max_chars: 500 } : { paper_id: gold(), cursor: next });
      seen.push(...result.pages.map((p) => p.page));
      expect(result.section).toMatchObject({ title: "Introduction", page_end: 2, page_end_basis: "next_heading_page", source: "pdf_bookmark" });
      expect(result.section!.resumed).toBe(calls > 0 ? true : undefined); // a continuation still says which section it belongs to
      calls += 1;
      if (result.next === null) break;
      expect(result.next, `call ${calls}`).toMatchObject({ stop_at_end: true, max_chars: 500, start_page: seen.at(-1) });
      expect(result.next!.end_page).toBeUndefined(); // the cut is on the last page of the section: nothing beyond it is pending
      next = result.next;
      expect(calls).toBeLessThan(30);
    }
    expect(calls).toBe(2); // page 1 fills the budget; the rest of page 2 follows in a second call
    expect([...new Set(seen)]).toEqual([1, 2]); // never on into "Related Work"'s own pages beyond the bound
  });

  it("unknown sections are errors that list the candidates; nothing is guessed", async () => {
    const candidates = ["Introduction (page 1)", "Related Work (page 2)", "Problem Definition (page 2)", "Method (page 3)", "Motion Model (page 3)", "Experiments (page 4)", "Conclusion (page 4)", "References (page 5)"];
    for (const section of ["Discussion", "e", "Introduction@4", "   "]) {
      const missing = expectError(await wire.call("read_paper_pages", { paper_id: gold(), section }), "section_not_found");
      expect(missing.candidates, section).toEqual(candidates);
      expect(missing.total, section).toBe(8);
    }
    expectError(await wire.call("read_paper_pages", { paper_id: gold(), section: "Introduction", start_page: 1 }), "invalid_arguments");
    expectError(await wire.call("read_paper_pages", { paper_id: gold(), section: "Introduction", cursor: { start_page: 1 } }), "invalid_arguments");
    // inferred headings (no bookmarks) are found the same way, labelled low confidence
    const zh = await read({ paper_id: id(ZH), section: "2 方法" });
    expect(zh).toMatchObject({ complete: true, next: null, section: { matched_how: "exact", source: "inferred_heading", confidence: "low", page_start: 2, page_end: 2 } });
    expect(zh.pages.map((p) => p.page)).toEqual([2]);
    expect(zh.pages[0]!.text).toContain("状态预测采用匀速模型");
    // "3 实验" runs until "4 结论" starts (page 3): the end page is an upper bound
    expect((await read({ paper_id: id(ZH), section: "3 实验" })).pages.map((p) => p.page)).toEqual([2, 3]);
    expect((await read({ paper_id: id(ZH), section: "实验" })).section).toMatchObject({ matched_how: "contains", title: "3 实验" });
    expect((await read({ paper_id: id(ZH), section: "3 实" })).section).toMatchObject({ matched_how: "prefix", title: "3 实验" });
    expect((await read({ paper_id: id(ZH), section: "参考文献" })).pages.map((p) => p.page)).toEqual([3, 4]); // to the end of the document
    expectError(await wire.call("read_paper_pages", { paper_id: id("blank.pdf"), section: "Introduction" }), "section_not_found");
  });
});

describe("cursors are bound to the source version", () => {
  it("a cursor from another text version is rejected; a forced refresh restores the real text", async () => {
    const paperId = id(ZH);
    const cut = await read({ paper_id: paperId, start_page: 1, end_page: 4, max_chars: 500 });
    const version = cut.source_version.text_sha256_16;
    // simulate "same PDF bytes, different extracted text" (as after an extractor change):
    // a consistently altered cache entry passes the structural checks but has another text version
    const paperDir = join(work.cacheDir, "papers");
    const file = readdirSync(paperDir)
      .map((name) => join(paperDir, name))
      .find((path) => path.includes(paperId.slice(1)) && path.endsWith(`${EXTRACT_VERSION}.json`))!;
    const entry = JSON.parse(readFileSync(file, "utf8")) as { pages: Array<{ text: string; text_sha256: string }>; text_digest: string };
    entry.pages[0]!.text = `${entry.pages[0]!.text} [altered]`;
    entry.pages[0]!.text_sha256 = sha256(entry.pages[0]!.text);
    entry.text_digest = sha256(entry.pages.map((p) => p.text_sha256).join(""));

    // this process still holds the true extraction in memory: the cursor keeps working here
    expectOk(await wire.call("read_paper_pages", { paper_id: paperId, cursor: cut.next }));
    writeFileSync(file, JSON.stringify(entry), "utf8");

    const other = await Wire.start(work.env);
    try {
      const rejected = await other.call("read_paper_pages", { paper_id: paperId, cursor: cut.next });
      expect(rejected.ok).toBe(false);
      expect(rejected.structured).toBeUndefined();
      expect(rejected.error).toMatchObject({ error: "source_version_changed", cursor_version: version, current_version: entry.text_digest.slice(0, 16) });
      expect(rejected.error!.message).toContain("start_page");
      const fresh = textOf(await other.call("read_paper_pages", { paper_id: paperId, start_page: 1 }));
      expect(fresh.source_version.text_sha256_16).toBe(entry.text_digest.slice(0, 16));
      expect(fresh.pages[0].text.endsWith("[altered]")).toBe(true);
      // a forced refresh re-parses every PDF from its bytes and overwrites the altered entry
      expect(textOf(await other.call("refresh_index", { force: true }))).toMatchObject({ parsed_now: 13, reused_from_cache: 0, status: "partial" });
      const restored = textOf(await other.call("read_paper_pages", { paper_id: paperId, start_page: 1 }));
      expect(restored.source_version.text_sha256_16).toBe(version);
      expect(restored.pages[0].text.endsWith("[altered]")).toBe(false);
      const resumed = textOf(await other.call("read_paper_pages", { paper_id: paperId, cursor: cut.next }));
      expect(resumed.pages[0]).toMatchObject({ page: cut.next!.start_page, from_offset: cut.next!.char_offset });
    } finally {
      await other.close();
    }
  }, 120_000);

  it("an offset at or beyond the page end is an error that names the page length", async () => {
    const paperId = id("english paper.pdf");
    const page = (await read({ paper_id: paperId, start_page: 2 })).pages[0]!;
    const record = await wire.call("read_paper_pages", { paper_id: paperId, start_page: 2, char_offset: page.text.length });
    expectError(record, "invalid_cursor");
    expect(record.error).toMatchObject({ page: 2, page_chars: page.text.length });
    expectError(await wire.call("read_paper_pages", { paper_id: paperId, start_page: 3 }), "page_out_of_range");
    expectError(await wire.call("read_paper_pages", { paper_id: paperId, cursor: { start_page: 1, char_offset: 0, version: "ffffffffffffffff" } }), "source_version_changed");
    // offset 0 of an empty page is valid (an empty page has nothing to skip)
    expect((await read({ paper_id: id("blank.pdf"), start_page: 1, char_offset: 0 })).pages[0]).toMatchObject({ page: 1, text: "", from_offset: 0, to_offset: 0 });
  });
});

describe("references and identifiers", () => {
  it("DOI / arXiv identifiers are normalized next to the untouched printed entry", async () => {
    const refs = textOf(await wire.call("get_paper_references", { paper_id: id(GOLD) }));
    expect(refs).toMatchObject({ status: "found", total: 5, returned: 5, truncated: false, next_offset: null, content_mode: "full" });
    expect(refs.entries.map((e: { ids?: unknown }) => e.ids ?? null)).toEqual([
      { doi: { value: "10.1000/xyz.123", url: "https://doi.org/10.1000/xyz.123" } },
      { arxiv: { id: "2203.01383", version: 2, url: "https://arxiv.org/abs/2203.01383v2" } },
      { arxiv: { id: "cs/0112017", version: null, url: "https://arxiv.org/abs/cs/0112017" } },
      { doi: { value: "10.1234/abc.def", url: "https://doi.org/10.1234/abc.def" } },
      null,
    ]);
    expect(refs.entries[0].raw_text).toContain("doi: 10.1000/xyz.123.");
    expect(refs.entries[1].raw_text).toContain("arXiv:2203.01383v2");
    expect(refs.entries[4].raw_text).toContain("No identifier at all");
    expect(refs.entries.map((e: { page_start: number; page_end: number }) => [e.page_start, e.page_end])).toEqual([
      [5, 5],
      [5, 5],
      [5, 5],
      [5, 5],
      [5, 5],
    ]);
  });

  it("reference paging is explicit; no reference section is a status, not an empty success", async () => {
    expect(textOf(await wire.call("get_paper_references", { paper_id: id(GOLD), offset: 0, limit: 2 }))).toMatchObject({ total: 5, returned: 2, truncated: true, next_offset: 2 });
    expect(textOf(await wire.call("get_paper_references", { paper_id: id(GOLD), offset: 4, limit: 2 }))).toMatchObject({ returned: 1, truncated: false, next_offset: null });
    expect(textOf(await wire.call("get_paper_references", { paper_id: id("blank.pdf") }))).toMatchObject({ status: "not_found", total: 0, entries: [] });
    expectError(await wire.call("get_paper_references", { paper_id: id("broken.pdf") }), "open_failed");
  });
});

interface SearchHit {
  paper_id: string;
  file_name: string;
  page: number;
  match_count: number;
  char_offset: number;
  snippet: string;
  rank: { exact: boolean; distinct_terms?: number; title_match?: boolean; pages_hit?: number };
  terms: Array<{ term: string; char_offset: number; snippet?: string; pages?: number[]; matched_as: string[]; count: number }>;
}
interface SearchOut {
  status: string;
  mode: string;
  hit_unit: string;
  note?: string;
  total_hit_pages: number;
  returned: number;
  truncated: boolean;
  papers_searched: number;
  papers_unavailable: Array<{ paper_id: string; code: string }>;
  term_stats?: Array<{ term: string; pages: number; papers: number }>;
  expanded_terms?: Array<{ term: string; alternatives: string[] }>;
  hits: SearchHit[];
  scope: { library: Record<string, unknown>; index: Record<string, unknown>; searched: { papers: number; pages: number; chars: number; paper_ids_filter: boolean }; limit: number; total_hits: number };
}

describe("search gold set on generated PDFs with planted terms", () => {
  const search = async (args: Record<string, unknown>): Promise<SearchOut> => {
    const record = await wire.call("search_papers", args);
    expectOk(record);
    return record.structured as unknown as SearchOut;
  };
  const hitsOf = async (args: Record<string, unknown>): Promise<SearchOut & { brief: Array<[string, number, boolean]> }> => {
    const result = await search({ ...args, limit: 100 });
    return { ...result, brief: result.hits.map((h) => [h.file_name === "gold tracking paper.pdf" ? "gold" : h.file_name, h.page, h.rank.exact]) };
  };

  it("page_and (the legacy default): every term on one page; a line-break hyphen no longer hides a match", async () => {
    expect((await hitsOf({ query: "adverse weather" })).brief).toEqual([["gold", 1, true], ["gold", 4, true]]);
    // ranked by number of matches on the page (page 4 has both "identity switch" phrases), then page order
    expect((await hitsOf({ query: "identity switch" })).brief).toEqual([["gold", 4, true], ["gold", 1, true], ["gold", 2, true]]);
    expect((await hitsOf({ query: "multi object tracking" })).brief).toEqual([["gold", 1, true]]);
    expect((await hitsOf({ query: "遮挡 外观" })).brief).toEqual([["gold", 3, true]]);
    expect((await hitsOf({ query: "low-light" })).brief).toEqual([["gold", 1, true]]);
    // terms that the corpus does not have are not forced to match
    expect((await hitsOf({ query: "Sentinel confidence" })).status).toBe("no_hits");
    expect((await hitsOf({ query: "BoT-SORT proximity ReID" })).status).toBe("no_hits");
    // the classic page-level miss: the terms never share a page
    const miss = await hitsOf({ query: "adverse kalman" });
    expect(miss).toMatchObject({ status: "no_hits", total_hit_pages: 0, mode: "page_and", hit_unit: "page" });
    expect(miss.note).toContain("says nothing about the literature");
    expect(miss.term_stats![0]).toEqual({ term: "adverse", pages: 2, papers: 1 });
    expect(miss.term_stats![1]).toMatchObject({ term: "kalman" });
    expect(miss.term_stats![1]!.pages).toBeGreaterThan(miss.term_stats![0]!.pages);
  });

  it("doc_and finds terms that live on different pages of one paper and shows where", async () => {
    const result = await hitsOf({ query: "adverse kalman", mode: "doc_and" });
    expect(result).toMatchObject({ mode: "doc_and", hit_unit: "paper", status: "ok", total_hit_pages: 1 });
    expect(result.hits[0]).toMatchObject({ file_name: "gold tracking paper.pdf", page: 1, rank: { exact: true, title_match: false, pages_hit: 3 } });
    expect(result.hits[0]!.terms.map((t) => [t.term, t.pages, t.count])).toEqual([
      ["adverse", [1, 4], 2],
      ["kalman", [2], 1],
    ]);
    // every paper that has both terms is found, each with a title match (the fixture titles all say "Synthetic"), ranked by match count
    const ranked = await hitsOf({ query: "tracking synthetic", mode: "doc_and" });
    expect([...ranked.hits.map((h) => h.file_name)].sort()).toEqual(["UPPER.PDF", "english paper.pdf", "gold tracking paper.pdf", "truncated.pdf"]);
    expect(ranked.hits.every((h) => h.rank.title_match === true)).toBe(true);
    const counts = ranked.hits.map((h) => h.match_count);
    expect(counts).toEqual([...counts].sort((a, b) => b - a));
  });

  it("phrase and or modes are exact about what they match", async () => {
    expect((await hitsOf({ query: "track reactivation", mode: "phrase" })).brief).toEqual([["gold", 3, true]]);
    expect((await hitsOf({ query: "reactivation track", mode: "phrase" })).status).toBe("no_hits");
    expect((await hitsOf({ query: "multi-object tracking", mode: "phrase" })).brief).toEqual([["gold", 1, true]]);
    // more matches on a page rank first: the two-column paper repeats the word 14 times per page
    expect((await hitsOf({ query: "occlusion", mode: "phrase" })).brief).toEqual([["two column paper.pdf", 1, true], ["two column paper.pdf", 2, true], ["gold", 1, true], ["gold", 2, true], ["gold", 5, true]]);
    const or = await hitsOf({ query: "identity weather", mode: "or" });
    expect(or.brief).toEqual([
      ["gold", 4, true],
      ["gold", 1, true],
      ["gold", 2, true],
    ]); // pages holding both terms rank above a page holding one
    expect(or.hits.map((h) => h.rank.distinct_terms)).toEqual([2, 2, 1]);
  });

  it("expand adds caller-supplied alternatives as non-exact hits and shows them", async () => {
    const result = await hitsOf({ query: "occlusion", expand: { occlusion: ["遮挡"] } });
    expect(result.expanded_terms).toEqual([{ term: "occlusion", alternatives: ["遮挡"] }]);
    expect(result.brief).toEqual([
      ["two column paper.pdf", 1, true],
      ["two column paper.pdf", 2, true],
      ["gold", 1, true],
      ["gold", 2, true],
      ["gold", 5, true],
      ["gold", 3, false],
    ]); // exact hits first, the hit found only through the alternative last
    const viaAlternative = result.hits[5]!.terms[0]!;
    expect(viaAlternative).toMatchObject({ term: "occlusion", matched_as: ["遮挡"], count: 1 });
    expect((await hitsOf({ query: "occlusion" })).hits.every((h) => h.rank.exact)).toBe(true);
    expect((await hitsOf({ query: "occlusion" })).expanded_terms).toBeUndefined();
    // Chinese search with an English alternative works the other way round
    expect((await hitsOf({ query: "遮挡", expand: { 遮挡: ["occlusion"] } })).total_hit_pages).toBe(6);
  });

  it("the result states its scope: library size, index state, what was searched, limit, truncation", async () => {
    const result = await search({ query: "occlusion", limit: 2 });
    expect(result.scope).toMatchObject({
      corpus: "local_pdf_text_layer",
      library: { files: 14, unique_papers: 13, ok: 7, partial: 3, failed: 3, not_indexed: 0 },
      index: { generation: 1, stale: false, extract_version: EXTRACT_VERSION },
      searched: { papers: 10, paper_ids_filter: false },
      limit: 2,
      total_hits: 5,
    });
    expect(result.scope.searched.pages).toBe(34);
    expect(result.scope.searched.chars).toBeGreaterThan(60_000);
    expect(result).toMatchObject({ returned: 2, truncated: true, papers_searched: 10, more_note: expect.stringContaining("3 hits not shown") });
    expect(await search({ query: "occlusion", limit: 100 })).toMatchObject({ returned: 5, truncated: false });
  });

  it("each hit is reproducible: the offset points at the term in the original page text", async () => {
    const result = await hitsOf({ query: "identity switch" });
    const squash = (s: string) => s.toLowerCase().replace(/[\s\-‐-‒]+/g, "");
    for (const hit of result.hits) {
      const text = (await readWhole(wire, id(GOLD), hit.page))[0]!.text;
      // the offset addresses the original page text (not the normalized search text)
      expect(squash(text.slice(hit.char_offset)).startsWith(squash(hit.terms.find((t) => t.char_offset === hit.char_offset)!.term)), `hit@${hit.page}`).toBe(true);
      for (const term of hit.terms) {
        expect(squash(text.slice(term.char_offset)).startsWith(squash(term.term)), `${term.term}@${hit.page}`).toBe(true);
        if (term.snippet !== undefined) expect(squash(text).includes(squash(term.snippet.replace(/^…|…$/g, ""))), term.snippet).toBe(true);
      }
    }
  });

  it("a paper_ids filter narrows the search and says so", async () => {
    const scoped = await hitsOf({ query: "kalman", paper_ids: [id("english paper.pdf"), id(GOLD)] });
    expect(scoped.brief).toEqual([["english paper.pdf", 1, true], ["gold", 2, true]]);
    expect(scoped.papers_searched).toBe(2);
    expect(textOf(await wire.call("search_papers", { query: "kalman", paper_ids: [id("english paper.pdf"), id(GOLD)] })).scope.searched.paper_ids_filter).toBe(true);
    expectError(await wire.call("search_papers", { query: "kalman", paper_ids: ["p0000000000000000"] }), "unknown_paper_id");
  });

  it("bad input is an explicit error", async () => {
    const failed = async (name: string, args: Record<string, unknown>): Promise<CallRecord> => {
      const record = await wire.call(name, args);
      expect(record.ok, `${name} ${JSON.stringify(args)}: ${JSON.stringify(record.error)}`).toBe(false);
      expect(record.isError).toBe(true);
      expect(record.structured).toBeUndefined();
      return record;
    };
    await failed("search_papers", { query: "" });
    expectError(await failed("search_papers", { query: "a b c d e f g h i j k" }), "invalid_query");
    await failed("search_papers", { query: "x", mode: "semantic" });
    // an expansion that cannot take effect is refused instead of silently ignored
    expectError(await failed("search_papers", { query: "occlusion", expand: { occluded: ["遮挡"] } }), "invalid_query");
    expectError(await failed("search_papers", { query: "occlusion", mode: "phrase", expand: { occlusion: ["遮挡"] } }), "invalid_query");
    await failed("read_paper_pages", { paper_id: id("english paper.pdf"), cursor: { start_page: 1, char_offset: -5 } });
  });
});

describe("optional local files: receipt ledger and user links", () => {
  let local: Wire;
  let work2: Work;

  beforeAll(async () => {
    work2 = makeWork("x-lit-reading-local-", ["base"], { X_LIT_RECEIPTS: "1", X_LIT_LINKS_FILE: join("__WORK__", "links.json") });
    work2.env.X_LIT_LINKS_FILE = join(work2.dir, "links.json");
    // the links file does not exist yet: that state must be reported, not hidden
    local = await Wire.start(work2.env);
  }, 60_000);

  afterAll(async () => {
    await local?.close();
    removeWork(work2);
  });

  it("delivery coverage counts what the tools returned and never claims reading", async () => {
    const list = textOf(await local.call("list_papers", {}));
    const byPath = (path: string) => (list.papers.find((p: { path: string }) => p.path === path) as { paper_id: string }).paper_id;
    const zh = byPath(ZH);
    const english = byPath("english paper.pdf");
    const before = textOf(await local.call("get_paper_structure", { paper_id: zh })).read_coverage;
    expect(before).toMatchObject({ basis: "local_delivery_ledger", text_pages: 4, fully_delivered: [], partially_delivered: [], not_delivered: [1, 2, 3, 4], rendered: [], ratio: 0, recorded_calls: 0, first_recorded_at: null });
    expect(before.note).toContain("says nothing about whether anything was read");

    const cutCall = textOf(await local.call("read_paper_pages", { paper_id: zh, start_page: 2, end_page: 4, max_chars: 500 }));
    expect(cutCall.complete).toBe(false);
    const partly = textOf(await local.call("get_paper_structure", { paper_id: zh })).read_coverage;
    expect(partly).toMatchObject({ text_pages: 4, fully_delivered: [], partially_delivered: [2], not_delivered: [1, 3, 4], ratio: 0, recorded_calls: 1 });

    const delivered = await readAll(local, zh, 1, 500);
    expectOk(await local.call("render_paper_page", { paper_id: zh, page: 4, scale: 1 }));
    expectOk(await local.call("read_paper_pages", { paper_id: english, start_page: 1 }));

    const after = textOf(await local.call("get_paper_structure", { paper_id: zh })).read_coverage;
    expect(after).toMatchObject({ text_pages: 4, fully_delivered: [1, 2, 3, 4], partially_delivered: [], not_delivered: [], rendered: [4], ratio: 1, recorded_calls: delivered.calls + 2 });
    expect(after.first_recorded_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(after.last_recorded_at! >= after.first_recorded_at!).toBe(true);
    expect(textOf(await local.call("get_paper_structure", { paper_id: english })).read_coverage).toMatchObject({ text_pages: 2, fully_delivered: [1], partially_delivered: [], not_delivered: [2], rendered: [], ratio: 0.5, recorded_calls: 1 });
    expect(textOf(await local.call("get_paper_structure", { paper_id: byPath("blank.pdf") })).read_coverage).toMatchObject({ text_pages: 0, fully_delivered: [], ratio: null });

    expect(filesBelow(work2.cacheDir).filter((f) => f.endsWith(".jsonl"))).toEqual(["receipts/receipts.jsonl"]);
    const lines = readFileSync(join(work2.cacheDir, "receipts", "receipts.jsonl"), "utf8").trim().split("\n");
    expect(lines).toHaveLength(delivered.calls + 3);
    for (const line of lines) {
      const entry = JSON.parse(line) as Record<string, unknown>;
      expect(Object.keys(entry).some((k) => /text|path|query|snippet|file|dir/iu.test(k))).toBe(false);
      expect(line).not.toContain("马氏距离");
      expect(line).not.toContain(work2.pdfRoot);
    }
  });

  it("links between papers exist only because the user declared them", async () => {
    const list = textOf(await local.call("list_papers", {}));
    const byPath = (path: string) => (list.papers.find((p: { path: string }) => p.path === path) as { paper_id: string }).paper_id;
    const main = byPath(ZH);
    const supplement = byPath("english paper.pdf");
    expect(textOf(await local.call("get_paper_structure", { paper_id: main })).related).toMatchObject({ status: "error", message: expect.stringContaining("X_LIT_LINKS_FILE cannot be read") });
    const file = join(work2.dir, "links.json");
    writeFileSync(file, JSON.stringify({ version: 1, links: [{ main, supplement, note: "appendix" }, { main, supplement: "p0000000000000000" }, { main: "bad", supplement }] }), "utf8");
    expect(textOf(await local.call("get_paper_structure", { paper_id: main })).related).toEqual({
      note: "declared by the user in X_LIT_LINKS_FILE; not guessed or verified by this server",
      status: "ok",
      papers: [{ paper_id: supplement, relation: "supplement", declared_by: "user_links_file", note: "appendix" }],
      warnings: ['links[2]: "main" and "supplement" must be paper_ids (p + 16 hex chars); entry ignored'],
    });
    expect(textOf(await local.call("get_paper_structure", { paper_id: supplement })).related.papers).toEqual([{ paper_id: main, relation: "main_paper", declared_by: "user_links_file", note: "appendix" }]);
    // nothing is paired by name, title or text: a paper nobody linked has no relations
    expect(textOf(await local.call("get_paper_structure", { paper_id: byPath("blank.pdf") })).related.papers).toEqual([]);
    writeFileSync(file, "{broken", "utf8");
    expect(textOf(await local.call("get_paper_structure", { paper_id: main })).related).toMatchObject({ status: "error", message: expect.stringContaining("not valid JSON") });
    // without X_LIT_LINKS_FILE and X_LIT_RECEIPTS the blocks are absent altogether
    const plain = textOf(await wire.call("get_paper_structure", { paper_id: id("blank.pdf") }));
    expect(plain.related).toBeUndefined();
    expect(plain.read_coverage).toBeUndefined();
    expect(filesBelow(work.cacheDir).some((f) => f.endsWith(".jsonl"))).toBe(false);
  });
});

describe("file cap", () => {
  it("X_LIT_MAX_FILES stops the scan and says so; the scope block is the place to see it", async () => {
    const capped = makeWork("x-lit-reading-cap-", ["base", "extended"], { X_LIT_MAX_FILES: "6" });
    const w = await Wire.start(capped.env);
    try {
      const list = textOf(await w.call("list_papers", {}));
      expect(list.scope.library).toMatchObject({ files: 6, file_cap_reached: true });
      expect(list.scope.library.unique_papers).toBe(list.total);
      expect(list.scope.note).toContain("not_indexed");
      const search = textOf(await w.call("search_papers", { query: "occlusion" }));
      expect(search.scope.library).toMatchObject({ files: 6, file_cap_reached: true });
      expect(search.papers_searched).toBeLessThan(6);
    } finally {
      await w.close();
      removeWork(capped);
    }
  }, 60_000);
});
