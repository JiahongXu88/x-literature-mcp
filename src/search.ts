/**
 * Deterministic full-text search over the extracted page text (no index server, no
 * embeddings, no network).
 *
 * Matching runs on a normalized form of the text; everything shown to a caller
 * (snippets, offsets) is taken from the ORIGINAL page text:
 *
 *   normalized = each character NFKC-folded and lower-cased; curly quotes mapped to
 *                straight quotes; then whitespace, hyphens, zero-width / format
 *                characters and control characters dropped.
 *
 * PDF text layers break words across lines ("多目\n标跟踪", "multi-\nobject") and
 * mix full-width with half-width forms ("ＭＯＴＡ"), so neither whitespace nor
 * hyphens may block a match. Dropping them from both sides only adds matches:
 * every query that matched before still matches, and `multi-object`, `multi object`
 * and `multiobject` now find each other.
 *
 * Modes:
 *   page_and  every term on the same page (the only mode before 0.3.0; default)
 *   phrase    the whole query as one contiguous phrase on a page
 *   or        any term on a page; pages with more distinct terms rank first
 *   doc_and   every term somewhere in the same document (hit unit = paper)
 */

export const MAX_QUERY_CHARS = 200;
export const MAX_TERMS = 10;
export const SEARCH_MODES = ["page_and", "phrase", "or", "doc_and"] as const;
export type SearchMode = (typeof SEARCH_MODES)[number];

const SNIPPET_BEFORE = 70;
const SNIPPET_AFTER = 140;
const SNIPPET_PAD = 20;
export const MAX_EVIDENCE_PAGES = 10;

/** single → '  double → " */
const SINGLE_QUOTES = new Set(["‘", "’", "‚", "‛"]);
const DOUBLE_QUOTES = new Set(["“", "”", "„", "‟"]);
const STRAIGHT_SINGLE = "'";
const STRAIGHT_DOUBLE = '"';

/** dropped after folding: hyphens and their variants, zero-width and format characters, whitespace, controls */
const DROP_AFTER_FOLD = new Set([0x2d, 0xad, 0x2010, 0x2011, 0x2012, 0x2043, 0x2212, 0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x2060, 0xfeff]);
const FORMAT_RANGE = new Set([0x200b, 0x200c, 0x200d, 0x200e, 0x200f]);

function isSpaceOrControl(codePoint: number): boolean {
  return codePoint <= 0x20 || (codePoint >= 0x7f && codePoint <= 0x9f) || /\s/u.test(String.fromCodePoint(codePoint));
}

/** code-point ranges on which NFKC, lower-casing and quote mapping are the identity */
function isInvariant(codePoint: number): boolean {
  return (
    (codePoint >= 0x3400 && codePoint <= 0x4dbf) ||
    (codePoint >= 0x4e00 && codePoint <= 0x9fff) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0x20000 && codePoint < 0x2f800)
  );
}

function foldUnit(codePoint: number, source: string, index: number, width: number): string {
  if (isInvariant(codePoint)) return source.slice(index, index + width);
  let folded = String.fromCodePoint(codePoint).normalize("NFKC").toLowerCase();
  if (SINGLE_QUOTES.has(folded)) return STRAIGHT_SINGLE;
  if (DOUBLE_QUOTES.has(folded)) return STRAIGHT_DOUBLE;
  if (folded.length === 1) {
    const code = folded.codePointAt(0)!;
    if (DROP_AFTER_FOLD.has(code) || FORMAT_RANGE.has(code) || isSpaceOrControl(code)) return "";
    return folded;
  }
  let out = "";
  for (const ch of folded) {
    const code = ch.codePointAt(0)!;
    if (SINGLE_QUOTES.has(ch)) out += STRAIGHT_SINGLE;
    else if (DOUBLE_QUOTES.has(ch)) out += STRAIGHT_DOUBLE;
    else if (!DROP_AFTER_FOLD.has(code) && !FORMAT_RANGE.has(code) && !isSpaceOrControl(code)) out += ch;
  }
  return out;
}

/**
 * Visits every character that survives normalization, in order, with its index in the
 * original text. `unit` is the folded form (usually one character; dropped units are skipped).
 */
function forEachUnit(text: string, visit: (originalIndex: number, unit: string) => void): void {
  const len = text.length;
  let i = 0;
  while (i < len) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      i += 1;
      if (code <= 0x20 || code === 0x7f || code === 0x2d) continue; // whitespace, controls, hyphen
      visit(i - 1, code >= 0x41 && code <= 0x5a ? String.fromCharCode(code + 0x20) : text[i - 1]!);
      continue;
    }
    const codePoint = text.codePointAt(i)!;
    const width = codePoint > 0xffff ? 2 : 1;
    const unit = foldUnit(codePoint, text, i, width);
    i += width;
    if (unit !== "") visit(i - width, unit);
  }
}

export interface NormalizedText {
  norm: string;
  /** norm index → original index */
  map: number[];
}

export function normalizeForSearch(text: string): NormalizedText {
  let norm = "";
  const map: number[] = [];
  forEachUnit(text, (index, unit) => {
    norm += unit;
    for (let k = 0; k < unit.length; k += 1) map.push(index);
  });
  return { norm, map };
}

/** Normalized text only (used for whole pages; no index map is kept). */
export function normalizeText(text: string): string {
  let norm = "";
  forEachUnit(text, (_index, unit) => {
    norm += unit;
  });
  return norm;
}

/** Original-text index of the character that produced `normIndex` (-1 when out of range). */
export function originalOffset(text: string, normIndex: number): number {
  if (normIndex < 0) return -1;
  let count = 0;
  let found = -1;
  forEachUnit(text, (index, unit) => {
    if (found >= 0) return;
    count += unit.length;
    if (count > normIndex) found = index;
  });
  return found;
}

export interface Snippet {
  /** excerpt of the ORIGINAL text with runs of whitespace collapsed to one space */
  snippet: string;
  /** 0-based offset in the page text of the matched term */
  char_offset: number;
  /** 0-based offset in the page text where the excerpt starts */
  snippet_offset: number;
}

export function snippetAround(text: string, normIndex: number): Snippet {
  const center = Math.max(0, originalOffset(text, normIndex));
  let lo = Math.max(0, center - SNIPPET_BEFORE);
  let hi = Math.min(text.length, center + SNIPPET_AFTER);
  for (let k = lo - 1; k >= Math.max(0, lo - SNIPPET_PAD); k -= 1) {
    if (/\s/u.test(text[k]!)) {
      lo = k + 1;
      break;
    }
  }
  for (let k = hi; k < Math.min(text.length, hi + SNIPPET_PAD); k += 1) {
    if (/\s/u.test(text[k]!)) {
      hi = k;
      break;
    }
  }
  const collapsed = text.slice(lo, hi).replace(/\s+/g, " ");
  const lead = collapsed.length - collapsed.trimStart().length;
  const body = collapsed.trim();
  const snippet = `${lo > 0 ? "…" : ""}${body}${hi < text.length ? "…" : ""}`;
  return { snippet, char_offset: center, snippet_offset: lo + lead };
}

export function occurrences(haystack: string, needle: string): { count: number; first: number } {
  if (needle === "") return { count: 0, first: -1 };
  let count = 0;
  let first = -1;
  let from = 0;
  for (;;) {
    const pos = haystack.indexOf(needle, from);
    if (pos < 0) break;
    if (first < 0) first = pos;
    count += 1;
    from = pos + needle.length;
  }
  return { count, first };
}

function checkLength(query: string): string {
  const trimmed = query.trim();
  if (trimmed === "") throw new Error("query must not be empty");
  if (trimmed.length > MAX_QUERY_CHARS) throw new Error(`query too long (${trimmed.length} > ${MAX_QUERY_CHARS} chars)`);
  return trimmed;
}

/**
 * The query terms (normalized, de-duplicated). Throws on unusable queries. Before
 * 0.3.0 terms beyond the tenth were dropped silently; now they are an error.
 */
export function parseQuery(query: string): string[] {
  const trimmed = checkLength(query);
  const terms = [...new Set(trimmed.split(/\s+/u).map((t) => normalizeText(t)).filter((t) => t !== ""))];
  if (terms.length === 0) throw new Error("query has no searchable characters");
  if (terms.length > MAX_TERMS) throw new Error(`query has ${terms.length} terms; at most ${MAX_TERMS} are allowed`);
  return terms;
}

export interface TermGroup {
  /** the term as typed */
  term: string;
  /** normalized form that is matched */
  normalized: string;
  /** normalized alternative terms supplied by the caller (`expand`), without the primary */
  alternatives: string[];
}

/**
 * Query → term groups. `expand` maps a query term to caller-supplied alternatives
 * (synonyms / translations). Alternatives never replace the primary: a hit that only
 * matched through alternatives is reported with `exact: false`.
 */
export function parseGroups(query: string, mode: SearchMode, expand?: Record<string, string[]>): TermGroup[] {
  const trimmed = checkLength(query);
  if (mode === "phrase" && expand !== undefined && Object.keys(expand).length > 0) {
    throw new Error("expand is not supported in phrase mode (the whole query is matched as one contiguous string)");
  }
  if (mode === "phrase") {
    const normalized = normalizeText(trimmed);
    if (normalized === "") throw new Error("query has no searchable characters");
    return [{ term: trimmed, normalized, alternatives: [] }];
  }
  const groups: TermGroup[] = [];
  const seen = new Set<string>();
  for (const term of trimmed.split(/\s+/u)) {
    const normalized = normalizeText(term);
    if (normalized === "" || seen.has(normalized)) continue;
    seen.add(normalized);
    const supplied = expand?.[term] ?? expand?.[normalized] ?? [];
    const alternatives = [...new Set((Array.isArray(supplied) ? supplied : []).map((a) => normalizeText(String(a))).filter((a) => a !== "" && a !== normalized))];
    groups.push({ term, normalized, alternatives });
  }
  if (groups.length === 0) throw new Error("query has no searchable characters");
  if (groups.length > MAX_TERMS) throw new Error(`query has ${groups.length} terms; at most ${MAX_TERMS} are allowed`);
  if (expand !== undefined) {
    // an expansion the caller asked for must have taken effect: never ignore it silently
    const unused = Object.keys(expand).filter((key) => !groups.some((g) => g.term === key || g.normalized === key));
    if (unused.length > 0) throw new Error(`expand names terms that are not in the query: ${unused.join(", ")}`);
  }
  return groups;
}

/** one search hit of one paper, before ranking */
export interface RankedCandidate {
  /** position of the paper in the index (file-name order): the tie-breaker */
  order: number;
  /** the paper title contains a query term or one of its alternatives */
  titleMatch: boolean;
  hit: PageHit | PaperHit;
}

/**
 * Explainable ranking. (1) hits of the query terms as typed before hits found only
 * through caller-supplied alternatives; (2) mode-specific: doc_and = title match,
 * then total matches; page modes = number of distinct terms, then matches;
 * (3) library order, then page.
 */
export function compareCandidates(mode: SearchMode, a: RankedCandidate, b: RankedCandidate): number {
  const pa = a.hit;
  const pb = b.hit;
  if (pa.exact !== pb.exact) return pa.exact ? -1 : 1;
  if (mode === "doc_and") {
    if (a.titleMatch !== b.titleMatch) return a.titleMatch ? -1 : 1;
    if (pa.matchCount !== pb.matchCount) return pb.matchCount - pa.matchCount;
  } else {
    if (pa.distinctTerms !== pb.distinctTerms) return pb.distinctTerms - pa.distinctTerms;
    if (pa.matchCount !== pb.matchCount) return pb.matchCount - pa.matchCount;
  }
  return a.order - b.order || pa.page - pb.page;
}

export interface NormalizedPage {
  page: number;
  /** original page text (snippets and offsets refer to it) */
  text: string;
  norm: string;
}

export function normalizePages(pages: Array<{ page: number; text: string }>): NormalizedPage[] {
  return pages.map((p) => ({ page: p.page, text: p.text, norm: normalizeText(p.text) }));
}

interface GroupMatch {
  count: number;
  first: number; // norm index of the first occurrence, -1 when none
  matchedAs: string[];
}

function matchGroup(norm: string, group: TermGroup): GroupMatch {
  let count = 0;
  let first = -1;
  const matchedAs: string[] = [];
  for (const form of [group.normalized, ...group.alternatives]) {
    const found = occurrences(norm, form);
    if (found.count === 0) continue;
    matchedAs.push(form);
    count += found.count;
    if (first < 0 || found.first < first) first = found.first;
  }
  return { count, first, matchedAs };
}

export interface TermEvidence {
  term: string;
  normalized: string;
  /** normalized forms that actually occurred (the primary and/or alternatives) */
  matched_as: string[];
  count: number;
  /** page this evidence is taken from */
  page: number;
  /** offset of the first occurrence in that page's text (-1 = term not found here) */
  char_offset: number;
  /** excerpt of the page text around the first occurrence ("" when not found here) */
  snippet: string;
  /** document mode: pages that contain the term (first MAX_EVIDENCE_PAGES) and the total */
  pages?: number[];
  pages_total?: number;
}

export interface PageHit {
  kind: "page";
  page: number;
  matchCount: number;
  distinctTerms: number;
  /** every term matched through its primary form (no term matched only via `expand`) */
  exact: boolean;
  /** norm index of the earliest matched occurrence on the page */
  first: number;
  terms: TermEvidence[];
}

export interface PaperHit {
  kind: "paper";
  /** page of the first occurrence of the first query term (where to start reading) */
  page: number;
  matchCount: number;
  distinctTerms: number;
  exact: boolean;
  pagesHit: number;
  terms: TermEvidence[];
}

function evidenceOf(group: TermGroup, page: NormalizedPage, match: GroupMatch, extra?: { pages: number[]; pages_total: number }): TermEvidence {
  return {
    term: group.term,
    normalized: group.normalized,
    matched_as: match.matchedAs,
    count: match.count,
    page: page.page,
    char_offset: match.first < 0 ? -1 : originalOffset(page.text, match.first),
    snippet: match.first < 0 ? "" : snippetAround(page.text, match.first).snippet,
    ...(extra ?? {}),
  };
}

export function searchDocument(pages: NormalizedPage[], groups: TermGroup[], mode: SearchMode): Array<PageHit | PaperHit> {
  if (mode === "doc_and") {
    interface Total {
      count: number;
      matchedAs: Set<string>;
      pages: number[];
      page: NormalizedPage;
      match: GroupMatch;
    }
    const totals: Total[] = groups.map(() => ({ count: 0, matchedAs: new Set<string>(), pages: [], page: undefined as unknown as NormalizedPage, match: { count: 0, first: -1, matchedAs: [] } }));
    let pagesHit = 0;
    for (const page of pages) {
      let any = false;
      groups.forEach((group, g) => {
        const m = matchGroup(page.norm, group);
        const t = totals[g]!;
        if (m.count === 0) return;
        any = true;
        t.count += m.count;
        t.pages.push(page.page);
        if (t.match.count === 0) {
          t.page = page;
          t.match = m;
        }
        for (const form of m.matchedAs) t.matchedAs.add(form);
      });
      if (any) pagesHit += 1;
    }
    if (!totals.every((t) => t.count > 0)) return [];
    return [
      {
        kind: "paper",
        page: totals[0]!.page.page,
        matchCount: totals.reduce((n, t) => n + t.count, 0),
        distinctTerms: groups.length,
        exact: totals.every((t, g) => t.matchedAs.has(groups[g]!.normalized)),
        pagesHit,
        terms: totals.map((t, g) => evidenceOf(groups[g]!, t.page, { ...t.match, count: t.count }, { pages: t.pages.slice(0, MAX_EVIDENCE_PAGES), pages_total: t.pages.length })),
      },
    ];
  }
  const hits: Array<PageHit | PaperHit> = [];
  for (const page of pages) {
    const matches = groups.map((group) => matchGroup(page.norm, group));
    const found = matches.filter((m) => m.count > 0);
    if (found.length < (mode === "or" ? 1 : groups.length)) continue;
    hits.push({
      kind: "page",
      page: page.page,
      matchCount: matches.reduce((n, m) => n + m.count, 0),
      distinctTerms: found.length,
      exact: matches.every((m, g) => m.count === 0 || m.matchedAs.includes(groups[g]!.normalized)),
      first: Math.min(...found.map((m) => m.first)),
      terms: matches.map((m, g) => evidenceOf(groups[g]!, page, m)),
    });
  }
  return hits;
}

export interface PageHitSummary {
  page: number;
  matchCount: number;
  snippet: string;
}

/** Search one page for all `terms` (normalized); undefined unless every term occurs. Kept from 0.1. */
export function searchPage(page: number, text: string, terms: string[]): PageHitSummary | undefined {
  const groups = terms.map((term) => ({ term, normalized: term, alternatives: [] }));
  const [hit] = searchDocument([{ page, text, norm: normalizeText(text) }], groups, "page_and");
  if (hit === undefined) return undefined;
  const first = hit.kind === "page" ? hit.terms[0] : undefined;
  return { page, matchCount: hit.matchCount, snippet: first !== undefined && first.count > 0 ? first.snippet : snippetAround(text, 0).snippet };
}

export interface TermStat {
  term: string;
  pages: number;
  papers: number;
}

/** Per-term reach over a set of documents (explains zero-hit AND queries). */
export function termStats(docs: NormalizedPage[][], groups: TermGroup[]): TermStat[] {
  return groups.map((group) => {
    let pages = 0;
    let papers = 0;
    for (const doc of docs) {
      let inPaper = false;
      for (const page of doc) {
        if (matchGroup(page.norm, group).count > 0) {
          pages += 1;
          inPaper = true;
        }
      }
      if (inPaper) papers += 1;
    }
    return { term: group.term, pages, papers };
  });
}
