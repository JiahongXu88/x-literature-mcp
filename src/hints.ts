/**
 * Cheap, deterministic hints that a page's text layer is not enough and the page
 * should be looked at with render_paper_page. Hints only: they never hide or alter
 * the text, and a page without hints can still be wrong.
 */

import type { PageFlag } from "./library.js";

export interface RenderHint {
  /** stable codes, most important first */
  reasons: string[];
  /** one sentence telling an agent what to do */
  advice: string;
}

const ADVICE: Record<string, string> = {
  empty_text: "no text layer on this page (scanned or image-only): read it from the render_paper_page image",
  low_text: "little text next to images (possible scan or figure page): check with render_paper_page",
  garbled_text: "the text layer is damaged (replacement / private-use glyphs): read the render_paper_page image instead",
  formula_symbols: "mathematical notation detected: formulas in the text layer may be garbled; verify with render_paper_page",
  table_like: "table-like rows detected: cell order in the text layer may be wrong; verify with render_paper_page",
  two_column_layout: "two-column layout: text follows PDF block order and may interleave the columns; check the order with render_paper_page",
};

/** Greek letters, mathematical alphanumeric symbols, super/subscripts and common math operators */
const MATH_CHARS = new RegExp(
  "[\\u0370-\\u03ff\\u{1d400}-\\u{1d7ff}\\u2070-\\u209f\\u00b2\\u00b3\\u00b9\\u2212=+" +
    "\\u00d7\\u00f7\\u2211\\u220f\\u222b\\u2202\\u2207\\u221a\\u2260\\u2264\\u2265\\u2248\\u2261\\u00b1\\u221d\\u221e" +
    "\\u2208\\u2209\\u2282\\u2283\\u222a\\u2229\\u2200\\u2203\\u2192\\u2190\\u2194\\u21d2\\u21d4\\u2219]",
  "gu",
);
const TABLE_ROW = /\S+(?:\s{2,}\S+){3,}/u;
const CELL = /\S+/gu;

export function looksLikeFormula(text: string): boolean {
  const chars = text.replace(/\s+/g, "").length;
  if (chars === 0) return false;
  const math = (text.match(MATH_CHARS) ?? []).length;
  return math >= 8 && math / chars >= 0.012;
}

export function looksLikeTable(text: string): boolean {
  let rows = 0;
  for (const line of text.split("\n")) {
    if (!TABLE_ROW.test(line)) continue;
    const cells = line.match(CELL) ?? [];
    const numeric = cells.filter((cell) => /\d/u.test(cell)).length;
    if (cells.length >= 4 && numeric >= Math.ceil(cells.length / 2)) rows += 1;
  }
  return rows >= 3;
}

export function renderHint(page: { text: string; flags: readonly PageFlag[] }): RenderHint | null {
  const reasons: string[] = [];
  for (const flag of ["empty_text", "low_text", "garbled_text"] as const) {
    if (page.flags.includes(flag)) reasons.push(flag);
  }
  if (!reasons.includes("empty_text") && looksLikeFormula(page.text)) reasons.push("formula_symbols");
  if (!reasons.includes("empty_text") && looksLikeTable(page.text)) reasons.push("table_like");
  if (page.flags.includes("two_column_layout")) reasons.push("two_column_layout");
  if (reasons.length === 0) return null;
  return { reasons, advice: reasons.map((reason) => ADVICE[reason]).join("; ") };
}
