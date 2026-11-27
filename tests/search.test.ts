import { describe, expect, it } from "vitest";

import {
  MAX_QUERY_CHARS,
  MAX_TERMS,
  compareCandidates,
  normalizeForSearch,
  normalizePages,
  normalizeText,
  occurrences,
  originalOffset,
  parseGroups,
  parseQuery,
  searchDocument,
  searchPage,
  snippetAround,
  termStats,
  type PageHit,
  type PaperHit,
  type RankedCandidate,
  type SearchMode,
} from "../src/search.js";

const pagesOf = (hits: Array<PageHit | PaperHit>): number[] => hits.map((h) => h.page);

/** The first three pages of the synthetic "gold tracking paper" fixture, as its text layer reads. */
const GOLD = normalizePages([
  { page: 1, text: "A Synthetic Study of Multi-Object Tracking Under Occlusion\nAbstract\nMulti-object tracking is evaluated with synthetic data under adverse weather\nand heavy occlusion. We report identity switch statistics for every sequence.\n1 Introduction\nWe study multi-\nobject tracking with generated scenes." },
  { page: 2, text: "2 Related Work\nTracking-by-detection with a Kalman filter is a strong baseline [1].\nIdentity switch errors increase in crowded scenes with similar appearances.\n3 Problem Definition\nLong-term occlusion breaks the continuity of a tracklet association." },
  { page: 3, text: "4 Method\nThe tracker supports track reactivation after a long absence from the scene.\n遮挡情况下外观特征不可靠，运动预测承担主要关联作用。" },
  { page: 4, text: "5 Experiments\nrainy-day     74.2      68.9      121\n6 Conclusion\nThe synthetic tracker reduces identity switch errors in adverse weather." },
]);
const OTHER = normalizePages([{ page: 1, text: "Another synthetic paper about Kalman filters in navigation. No occlusion here." }]);

describe("normalization (matching only; results always come from the original text)", () => {
  it("Chinese substring matches across line breaks and full-width characters", () => {
    expect(searchPage(3, "结合卡尔\n曼滤波与外观特征", parseQuery("卡尔曼滤波"))).toMatchObject({ page: 3, matchCount: 1 });
    expect(searchPage(1, "ＭＯＴＡ达到７５.６", parseQuery("mota 75.6"))?.matchCount).toBe(2);
  });

  it("keeps an index map back to the original text", () => {
    const n = normalizeForSearch("A b\nＣ");
    expect(n.norm).toBe("abc");
    expect(n.map).toEqual([0, 2, 4]);
  });

  it("hyphens, zero-width / control characters and curly quotes do not block a match", () => {
    expect(normalizeText("multi-\nobject tracking")).toBe("multiobjecttracking");
    expect(normalizeText("multi-object tracking")).toBe(normalizeText("multi object tracking"));
    expect(normalizeText("multiobjecttracking")).toBe(normalizeText("Multi‑Object Tracking")); // non-breaking hyphen
    expect(normalizeText("a​b\u0000c")).toBe("abc");
    expect(normalizeText("don’t “quote”")).toBe('don\'t"quote"');
    expect(normalizeForSearch("Ａ-b Ｃ").map).toEqual([0, 2, 4]);
    expect(normalizeText("ＡＤＶＥＲＳＥ")).toBe("adverse");
  });

  it("offsets and snippets are taken from the original page text", () => {
    const text = `${"前".repeat(30)}multi-\nobject tracking${"后".repeat(30)}`;
    const position = normalizeText(text).indexOf("multiobject");
    expect(originalOffset(text, position)).toBe(30);
    const snippet = snippetAround(text, position);
    expect(snippet.char_offset).toBe(30);
    expect(text.slice(snippet.snippet_offset).replace(/\s+/g, " ")).toContain(snippet.snippet.replace(/^…|…$/g, ""));
    expect(snippet.snippet).toContain("multi- object tracking"); // only whitespace runs are collapsed
    expect(originalOffset(text, 10_000)).toBe(-1);
  });

  it("counts occurrences", () => {
    expect(occurrences("ababab", "ab")).toEqual({ count: 3, first: 0 });
    expect(occurrences("aaa", "aa")).toEqual({ count: 1, first: 0 }); // non-overlapping, as before 0.3.0
    expect(occurrences("abc", "")).toEqual({ count: 0, first: -1 });
  });

  it("rejects empty / whitespace / overlong queries and more than ten terms", () => {
    expect(() => parseQuery("")).toThrow(/empty/);
    expect(() => parseQuery("   \n ")).toThrow(/empty/);
    expect(() => parseQuery("x".repeat(MAX_QUERY_CHARS + 1))).toThrow(/too long/);
    expect(() => parseQuery(Array.from({ length: MAX_TERMS + 1 }, (_, i) => `t${i}`).join(" "))).toThrow(/at most 10/);
    expect(parseQuery(Array.from({ length: MAX_TERMS }, (_, i) => `t${i}`).join(" "))).toHaveLength(MAX_TERMS);
    expect(() => parseQuery("- -")).toThrow(/no searchable characters/);
  });

  it("all terms must occur on the page; English is case-insensitive (legacy entry point)", () => {
    const terms = parseQuery("ByteTrack 遮挡");
    expect(searchPage(1, "bytetrack handles occlusion", terms)).toBeUndefined();
    expect(searchPage(1, "BYTETRACK 在遮挡下", terms)?.matchCount).toBe(2);
    expect(searchPage(1, "byte-track 在遮挡下", terms)?.matchCount).toBe(2);
  });
});

describe("search modes on a synthetic document (gold set)", () => {
  it("page_and (the default, and the only mode before 0.3.0): every term on the same page", () => {
    expect(pagesOf(searchDocument(GOLD, parseGroups("adverse weather", "page_and"), "page_and"))).toEqual([1, 4]);
    expect(searchDocument(GOLD, parseGroups("adverse kalman", "page_and"), "page_and")).toEqual([]); // terms on different pages: the classic page-level miss
    expect(pagesOf(searchDocument(GOLD, parseGroups("遮挡 外观", "page_and"), "page_and"))).toEqual([3]);
    // before 0.3.0 the line-break hyphen split "multi-object" from "multi object"
    expect(pagesOf(searchDocument(GOLD, parseGroups("multi object tracking", "page_and"), "page_and"))).toEqual([1]);
  });

  it("phrase: the whole query contiguous on one page", () => {
    expect(pagesOf(searchDocument(GOLD, parseGroups("multi object tracking", "phrase"), "phrase"))).toEqual([1]);
    expect(pagesOf(searchDocument(GOLD, parseGroups("multi-object tracking", "phrase"), "phrase"))).toEqual([1]);
    expect(searchDocument(GOLD, parseGroups("tracking multi object", "phrase"), "phrase")).toEqual([]);
    expect(pagesOf(searchDocument(GOLD, parseGroups("adverse weather", "phrase"), "phrase"))).toEqual([1, 4]);
    expect(searchDocument(GOLD, parseGroups("weather adverse", "phrase"), "phrase")).toEqual([]);
  });

  it("or: any term; pages with more distinct terms rank first", () => {
    const hits = searchDocument(GOLD, parseGroups("adverse identity", "or"), "or");
    expect(hits.map((h) => [h.page, h.distinctTerms, h.exact])).toEqual([
      [1, 2, true],
      [2, 1, true],
      [4, 2, true],
    ]);
    const only = hits.filter((h) => h.distinctTerms === 1)[0] as PageHit;
    expect(only.terms.find((t) => t.term === "adverse")).toMatchObject({ count: 0, char_offset: -1, snippet: "" });
    expect(only.terms.find((t) => t.term === "identity")?.snippet).toContain("Identity switch");
  });

  it("doc_and: every term somewhere in the same paper, with per-term page evidence", () => {
    const hits = searchDocument(GOLD, parseGroups("adverse identity", "doc_and"), "doc_and");
    expect(hits).toHaveLength(1);
    const hit = hits[0] as PaperHit;
    expect(hit).toMatchObject({ kind: "paper", page: 1, distinctTerms: 2, exact: true, pagesHit: 3 });
    expect(hit.terms.map((t) => [t.term, t.count, t.pages, t.pages_total, t.page])).toEqual([
      ["adverse", 2, [1, 4], 2, 1],
      ["identity", 3, [1, 2, 4], 3, 1],
    ]);
    // the same terms that never share a page are found at document level
    expect(searchDocument(GOLD, parseGroups("adverse kalman", "doc_and"), "doc_and")).toHaveLength(1);
    expect(searchDocument(OTHER, parseGroups("adverse identity", "doc_and"), "doc_and")).toEqual([]);
  });

  it("ranking inputs: match counts and evidence offsets are explainable", () => {
    const hit = (searchDocument(GOLD, parseGroups("identity switch", "page_and"), "page_and") as PageHit[])[0]!;
    expect(hit).toMatchObject({ page: 1, matchCount: 2, distinctTerms: 2, exact: true });
    expect(GOLD[0]!.text.slice(hit.terms[0]!.char_offset)).toMatch(/^identity switch/i);
    expect(hit.terms[0]!.matched_as).toEqual(["identity"]);
  });

  it("expand: caller-supplied alternatives add hits that are marked as not exact", () => {
    const groups = parseGroups("occlusion", "page_and", { occlusion: ["遮挡"] });
    expect(groups[0]).toEqual({ term: "occlusion", normalized: "occlusion", alternatives: ["遮挡"] });
    const hits = searchDocument(GOLD, groups, "page_and") as PageHit[];
    expect(hits.map((h) => [h.page, h.exact])).toEqual([
      [1, true],
      [2, true],
      [3, false],
    ]);
    expect(hits[2]!.terms[0]).toMatchObject({ matched_as: ["遮挡"], count: 1 });
    // without `expand` nothing is widened automatically
    expect(pagesOf(searchDocument(GOLD, parseGroups("occlusion", "page_and"), "page_and"))).toEqual([1, 2]);
    // an alternative that equals the primary is not an expansion
    expect(parseGroups("track", "page_and", { track: ["track", " tracks"] })[0]!.alternatives).toEqual(["tracks"]);
    // an expansion that cannot take effect is an error, never a silent no-op
    expect(() => parseGroups("occlusion", "page_and", { occluded: ["遮挡"] })).toThrow(/not in the query: occluded/);
    expect(() => parseGroups("occlusion", "phrase", { occlusion: ["遮挡"] })).toThrow(/not supported in phrase mode/);
  });

  it("term_stats explains a zero-hit AND query", () => {
    const stats = termStats([GOLD, OTHER], parseGroups("adverse kalman", "page_and"));
    expect(stats).toEqual([
      { term: "adverse", pages: 2, papers: 1 },
      { term: "kalman", pages: 2, papers: 2 },
    ]);
  });

  it("ranking is explainable: exact before expanded, title match / distinct terms / matches, then library order", () => {
    const pageHit = (page: number, matchCount: number, distinctTerms: number, exact = true): PageHit => ({ kind: "page", page, matchCount, distinctTerms, exact, first: 0, terms: [] });
    const paperHit = (matchCount: number, distinctTerms: number): PaperHit => ({ kind: "paper", page: 1, matchCount, distinctTerms, exact: true, pagesHit: 1, terms: [] });
    type Candidate = [label: string, order: number, titleMatch: boolean, hit: PageHit | PaperHit];
    const rank = (mode: SearchMode, candidates: Candidate[]): string[] =>
      candidates
        .map(([label, order, titleMatch, hit]): RankedCandidate & { label: string } => ({ label, order, titleMatch, hit }))
        .sort((a, b) => compareCandidates(mode, a, b))
        .map((c) => c.label);
    // doc_and: a title match outranks more matches; otherwise more matches first; then library order
    expect(rank("doc_and", [["c", 3, false, paperHit(9, 2)], ["b", 2, false, paperHit(9, 2)], ["a", 1, true, paperHit(2, 2)]])).toEqual(["a", "b", "c"]);
    expect(rank("doc_and", [["few", 9, false, paperHit(3, 2)], ["many", 1, false, paperHit(5, 2)]])).toEqual(["many", "few"]);
    // page modes: the title is not a ranking signal; more distinct terms, then more matches, then page
    expect(rank("page_and", [["title", 1, true, pageHit(1, 9, 1)], ["both", 2, false, pageHit(1, 2, 2)]])).toEqual(["both", "title"]);
    expect(rank("page_and", [["few", 1, false, pageHit(1, 2, 1)], ["many", 2, false, pageHit(4, 5, 1)]])).toEqual(["many", "few"]);
    expect(rank("or", [["p7", 1, false, pageHit(7, 3, 2)], ["p3", 1, false, pageHit(3, 3, 2)]])).toEqual(["p3", "p7"]);
    // a hit found only through an alternative ranks after every exact hit, whatever its counts
    expect(rank("page_and", [["alt", 1, true, pageHit(1, 50, 3, false)], ["exact", 9, false, pageHit(9, 1, 1)]])).toEqual(["exact", "alt"]);
    expect(rank("doc_and", [["alt", 1, true, { ...paperHit(50, 3), exact: false }], ["exact", 9, false, paperHit(1, 1)]])).toEqual(["exact", "alt"]);
  });

  it("parseGroups de-duplicates terms and keeps them as typed", () => {
    expect(parseGroups("跟踪 跟踪 MOTS", "page_and")).toEqual([
      { term: "跟踪", normalized: "跟踪", alternatives: [] },
      { term: "MOTS", normalized: "mots", alternatives: [] },
    ]);
    expect(() => parseGroups("  ", "or")).toThrow(/empty/);
  });
});
