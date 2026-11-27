/**
 * Optional local delivery ledger (off by default: X_LIT_RECEIPTS=1).
 *
 * It records WHICH pages the tools returned, how much of each page, and which pages
 * were rendered — as one JSON line per call in a local file. It never stores page
 * text, snippets, file system paths or queries. The ledger is the only basis of the
 * `read_coverage` figure: it measures what the tools delivered, not whether anyone
 * read, understood or verified anything.
 */

import { randomBytes } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";

import { log } from "./log.js";

export interface ReadReceipt {
  tool: "read_paper_pages";
  paper_id: string;
  sha256_prefix: string;
  pages: Array<{ page: number; from: number; to: number; page_chars: number }>;
  complete: boolean;
}

export interface RenderReceipt {
  tool: "render_paper_page";
  paper_id: string;
  sha256_prefix: string;
  page: number;
  scale: number;
}

export type ReceiptEntry = ReadReceipt | RenderReceipt;

interface LedgerLine {
  ts?: unknown;
  tool?: unknown;
  paper_id?: unknown;
  page?: unknown;
  pages?: unknown;
}

export interface Coverage {
  basis: "local_delivery_ledger";
  text_pages: number;
  fully_delivered: number[];
  partially_delivered: number[];
  not_delivered: number[];
  rendered: number[];
  /** fully delivered text pages / text pages; null when the paper has no text page */
  ratio: number | null;
  recorded_calls: number;
  first_recorded_at: string | null;
  last_recorded_at: string | null;
  note: string;
}

export const COVERAGE_NOTE =
  "counts pages whose text the tools returned and pages that were rendered; it says nothing about whether anything was read, understood or verified";

export class ReceiptLog {
  private warned = false;

  private constructor(
    readonly file: string,
    readonly sessionId: string,
  ) {}

  static create(file: string): ReceiptLog {
    return new ReceiptLog(file, randomBytes(4).toString("hex"));
  }

  record(entry: ReceiptEntry): void {
    const line = `${JSON.stringify({ ts: new Date().toISOString(), session: this.sessionId, ...entry })}\n`;
    appendFile(this.file, line, "utf8").catch(() => {
      if (this.warned) return;
      this.warned = true;
      log("receipts: cannot append to the ledger; no further receipts are recorded in this process");
    });
  }

  private async ledger(paperId: string): Promise<LedgerLine[]> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch {
      return [];
    }
    const lines: LedgerLine[] = [];
    for (const raw of text.split("\n")) {
      if (raw.trim() === "") continue;
      try {
        const parsed = JSON.parse(raw) as LedgerLine;
        if (parsed.paper_id === paperId) lines.push(parsed);
      } catch {
        // a torn last line (process died mid-append) is ignored
      }
    }
    return lines;
  }

  /** What the ledger says was delivered for one paper; `textPages` = its 1-based pages that have text. */
  async coverage(paperId: string, textPages: number[]): Promise<Coverage> {
    const lines = await this.ledger(paperId);
    const spans = new Map<number, Array<[number, number]>>();
    const lengths = new Map<number, number>();
    const rendered = new Set<number>();
    for (const line of lines) {
      if (line.tool === "render_paper_page" && typeof line.page === "number") rendered.add(line.page);
      if (line.tool !== "read_paper_pages" || !Array.isArray(line.pages)) continue;
      for (const p of line.pages as Array<Record<string, unknown>>) {
        const page = p.page;
        const from = p.from;
        const to = p.to;
        const chars = p.page_chars;
        if (typeof page !== "number" || typeof from !== "number" || typeof to !== "number" || typeof chars !== "number") continue;
        if (to <= from) continue;
        (spans.get(page) ?? spans.set(page, []).get(page)!).push([from, to]);
        lengths.set(page, chars);
      }
    }
    const full: number[] = [];
    const partial: number[] = [];
    const none: number[] = [];
    for (const page of textPages) {
      const list = (spans.get(page) ?? []).slice().sort((a, b) => a[0] - b[0]);
      const length = lengths.get(page);
      if (list.length === 0 || length === undefined) {
        none.push(page);
        continue;
      }
      let covered = 0;
      let reach = 0;
      for (const [from, to] of list) {
        if (to <= reach) continue;
        covered += to - Math.max(from, reach);
        reach = Math.max(reach, to);
      }
      (covered >= length ? full : partial).push(page);
    }
    const stamps = lines.map((l) => l.ts).filter((ts): ts is string => typeof ts === "string").sort();
    return {
      basis: "local_delivery_ledger",
      text_pages: textPages.length,
      fully_delivered: full,
      partially_delivered: partial,
      not_delivered: none,
      rendered: [...rendered].sort((a, b) => a - b),
      ratio: textPages.length === 0 ? null : Math.round((full.length / textPages.length) * 1000) / 1000,
      recorded_calls: lines.length,
      first_recorded_at: stamps[0] ?? null,
      last_recorded_at: stamps[stamps.length - 1] ?? null,
      note: COVERAGE_NOTE,
    };
  }
}

/** Create the ledger folder once; failures are reported by the first append, not here. */
export async function ensureReceiptDir(file: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true }).catch(() => undefined);
}
