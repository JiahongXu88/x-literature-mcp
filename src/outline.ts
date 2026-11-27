/**
 * One section outline per paper, from the best structure the PDF offers:
 * native bookmarks when there are at least two, otherwise headings inferred from
 * font / numbering heuristics. Page ranges say how sure they are: a heading's page
 * is where the heading text was found; the end page is only an upper bound (the
 * page where the next heading starts, or the end of the document).
 */

import type { Extraction } from "./library.js";

export type OutlineSource = "pdf_bookmark" | "inferred_heading";
export type PageEndBasis = "next_heading_page" | "document_end";

export interface OutlineEntry {
  /** 0-based position in `outline` */
  index: number;
  title: string;
  /** bookmark level (1 = top level); null for inferred headings */
  level: number | null;
  page_start: number;
  /** inclusive upper bound; see page_end_basis */
  page_end: number;
  page_end_basis: PageEndBasis;
  source: OutlineSource;
  /** how reliable the heading location is: bookmarks are authored, inferred headings are guesses */
  confidence: "high" | "low";
}

export function buildOutline(ex: Pick<Extraction, "toc" | "headings" | "pageCount">): OutlineEntry[] {
  const pageCount = ex.pageCount;
  if (ex.toc.length >= 2) {
    const bookmarks = ex.toc
      .map((entry) => ({ level: Number(entry[0]), title: String(entry[1] ?? "").trim(), page: Number(entry[2]) }))
      .filter((b) => b.title !== "" && Number.isInteger(b.page) && b.page >= 1 && b.page <= pageCount)
      .sort((a, b) => a.page - b.page);
    return bookmarks.map((b, i) => {
      // a section ends where the next heading of the same or a higher level starts
      const next = bookmarks.slice(i + 1).find((candidate) => !Number.isInteger(b.level) || candidate.level <= b.level);
      return {
        index: i,
        title: b.title,
        level: Number.isInteger(b.level) && b.level >= 1 ? b.level : null,
        page_start: b.page,
        page_end: next === undefined ? pageCount : Math.max(b.page, next.page),
        page_end_basis: next === undefined ? ("document_end" as const) : ("next_heading_page" as const),
        source: "pdf_bookmark" as const,
        confidence: "high" as const,
      };
    });
  }
  const seen = new Set<string>();
  const headings = ex.headings
    .filter((h) => {
      const key = `${h.page}\u0000${h.text}`;
      if (seen.has(key) || h.page < 1 || h.page > pageCount) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => a.page - b.page);
  return headings.map((h, i) => {
    const next = headings[i + 1];
    return {
      index: i,
      title: h.text,
      level: null,
      page_start: h.page,
      page_end: next === undefined ? pageCount : Math.max(h.page, next.page),
      page_end_basis: next === undefined ? ("document_end" as const) : ("next_heading_page" as const),
      source: "inferred_heading" as const,
      confidence: "low" as const,
    };
  });
}

/** comparison key: NFKC, lower-case, without whitespace and section punctuation ("3. 实验" = "3 实验") */
export function sectionKey(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\-.．、:：,，;；()（）[\]【】]/gu, "");
}

export type SectionResolution =
  | { ok: true; entry: OutlineEntry; how: "exact" | "prefix" | "contains" }
  | { ok: false; code: "section_not_found" | "ambiguous_section"; candidates: string[]; total: number };

const MAX_CANDIDATES = 12;
const label = (entry: OutlineEntry): string => `${entry.title} (page ${entry.page_start})`;

/**
 * Resolve a caller-supplied section name against the outline: exact title first, then
 * prefix (at least two characters), then substring (at least two characters).
 * "<title>@<page>" pins the start page (for repeated titles such as two "Introduction"
 * bookmarks). Several equally good matches are an error that lists them instead of a
 * silent pick; so is anything a one-character query could only fragment-match.
 */
export function resolveSection(outline: OutlineEntry[], query: string): SectionResolution {
  const text = query.trim();
  const none = (list: OutlineEntry[]): SectionResolution => ({ ok: false, code: "section_not_found", candidates: list.slice(0, MAX_CANDIDATES).map(label), total: list.length });
  if (text === "") return none(outline);
  const pinned = /^(.*?)\s*@\s*(\d+)$/u.exec(text);
  const wanted = sectionKey(pinned === null ? text : (pinned[1] ?? ""));
  const page = pinned === null ? undefined : Number(pinned[2]);
  const eligible = outline.filter((e) => page === undefined || e.page_start === page);
  // a one-character query (e.g. "e") is only accepted as a complete title: as a prefix or
  // fragment it would pick a section almost at random
  if (wanted === "" || eligible.length === 0 || (wanted.length < 2 && !eligible.some((e) => sectionKey(e.title) === wanted))) return none(outline);
  const keys = eligible.map((e) => sectionKey(e.title));
  const exact = eligible.filter((_e, i) => keys[i] === wanted);
  const prefix = eligible.filter((_e, i) => keys[i]!.startsWith(wanted) || (wanted.startsWith(keys[i]!) && keys[i]!.length >= 2));
  const contains = eligible.filter((_e, i) => keys[i]!.includes(wanted));
  for (const [list, how] of [
    [exact, "exact"],
    [prefix, "prefix"],
    [contains, "contains"],
  ] as const) {
    if (list.length === 1) return { ok: true, entry: list[0]!, how };
    if (list.length > 1) return { ok: false, code: "ambiguous_section", candidates: list.slice(0, MAX_CANDIDATES).map(label), total: list.length };
  }
  return none(outline);
}
