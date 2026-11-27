#!/usr/bin/env node
/**
 * X Literature MCP (x-literature-mcp) — local stdio MCP server.
 * stdout carries MCP protocol messages only; diagnostics go to stderr.
 */

import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

import { Library, configFromEnv, log } from "./library.js";
import { registerTools } from "./tools.js";

/** Must equal package.json "version" (checked by tests/version.test.ts). */
export const SERVER_VERSION = "0.3.0";

/** Shown to MCP hosts that read the server `instructions` field; the first line is self-contained. */
const INSTRUCTIONS = [
  "X Literature MCP gives read-only access to ONE local folder of PDF papers. No network, no LLM, no semantic search.",
  "Workflow: search_papers (find pages in the local corpus) -> get_paper_structure (outline, page flags, source_version) -> read_paper_pages (page text; follow `next` until null; pass cursor = next) -> render_paper_page (image of a page).",
  "Search covers only the indexed local text: 0 hits says nothing about the literature at large. Snippets, offsets and reference fields are extracted from the PDF text layer; verify formulas, tables, figures and two-column order on the rendered page.",
  "Results are one JSON object, delivered as structuredContent and as text.",
].join("\n");

async function main(): Promise<void> {
  let library: Library;
  try {
    library = new Library(configFromEnv());
  } catch (error) {
    log(`startup failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }
  const server = new McpServer({ name: "x-literature", version: SERVER_VERSION }, { instructions: INSTRUCTIONS });
  registerTools(server, library);
  await server.connect(new StdioServerTransport());
  log(`ready v${SERVER_VERSION} (pdf_root=${library.config.pdfRoot}, cache_dir=${library.config.cacheDir}, content_mode=${library.config.contentMode})`);
}

main().catch((error: unknown) => {
  log(`fatal: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  process.exit(1);
});
