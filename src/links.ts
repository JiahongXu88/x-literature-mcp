/**
 * Explicit, user-authored links between papers (e.g. a main paper and its
 * supplementary material).
 *
 * Nothing is guessed: the server never pairs papers by file name, title or text.
 * A link exists only because the user wrote it into a JSON file
 * (X_LIT_LINKS_FILE) and named both papers by paper_id. The file is read on every
 * call, never written by the server.
 *
 *   {
 *     "version": 1,
 *     "links": [
 *       { "main": "p0123456789abcdef", "supplement": "pfedcba9876543210", "note": "optional" }
 *     ]
 *   }
 */

import { readFile } from "node:fs/promises";

import type { Paper } from "./library.js";

export interface PaperLink {
  main: string;
  supplement: string;
  note?: string;
}

export interface RelatedPaper {
  paper_id: string;
  relation: "supplement" | "main_paper";
  declared_by: "user_links_file";
  note: string | null;
}

export type LinksState =
  | { status: "disabled" }
  | { status: "error"; message: string }
  | { status: "ok"; warnings: string[] };

const PAPER_ID = /^p[0-9a-f]{16}$/;

export async function loadLinks(file: string | undefined): Promise<{ state: LinksState; links: PaperLink[] }> {
  if (file === undefined) return { state: { status: "disabled" }, links: [] };
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    return { state: { status: "error", message: `X_LIT_LINKS_FILE cannot be read: ${error instanceof Error ? error.message : String(error)}` }, links: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { state: { status: "error", message: `X_LIT_LINKS_FILE is not valid JSON: ${error instanceof Error ? error.message : String(error)}` }, links: [] };
  }
  const root = parsed as { version?: unknown; links?: unknown };
  if (root.version !== 1 || !Array.isArray(root.links)) {
    return { state: { status: "error", message: 'X_LIT_LINKS_FILE must be {"version": 1, "links": [...]}' }, links: [] };
  }
  const warnings: string[] = [];
  const links: PaperLink[] = [];
  root.links.forEach((raw, index) => {
    const item = raw as { main?: unknown; supplement?: unknown; note?: unknown };
    if (typeof item.main !== "string" || typeof item.supplement !== "string" || !PAPER_ID.test(item.main) || !PAPER_ID.test(item.supplement)) {
      warnings.push(`links[${index}]: "main" and "supplement" must be paper_ids (p + 16 hex chars); entry ignored`);
      return;
    }
    if (item.main === item.supplement) {
      warnings.push(`links[${index}]: a paper cannot be its own supplement; entry ignored`);
      return;
    }
    if (item.note !== undefined && typeof item.note !== "string") {
      warnings.push(`links[${index}]: "note" must be a string; note ignored`);
      links.push({ main: item.main, supplement: item.supplement });
      return;
    }
    links.push({ main: item.main, supplement: item.supplement, ...(item.note !== undefined ? { note: item.note } : {}) });
  });
  return { state: { status: "ok", warnings }, links };
}

/** Links of `paper` whose other end exists in the current index. */
export function relatedPapers(links: PaperLink[], paper: Paper, lookup: (paperId: string) => Paper | undefined): RelatedPaper[] {
  const out: RelatedPaper[] = [];
  for (const link of links) {
    const other = link.main === paper.paperId ? link.supplement : link.supplement === paper.paperId ? link.main : undefined;
    if (other === undefined || lookup(other) === undefined) continue;
    out.push({
      paper_id: other,
      relation: link.main === paper.paperId ? "supplement" : "main_paper",
      declared_by: "user_links_file",
      note: link.note ?? null,
    });
  }
  return out;
}
