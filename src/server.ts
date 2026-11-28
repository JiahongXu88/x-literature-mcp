#!/usr/bin/env node
/**
 * X Literature MCP (x-literature-mcp) — local stdio MCP server.
 * stdout carries MCP protocol messages only; diagnostics go to stderr.
 *
 * Seven local tools over one folder of PDFs and — only when explicitly enabled with environment
 * variables — optional public-discovery tools (network). See optional.ts.
 */

import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

import { Library, configFromEnv, log } from "./library.js";
import { optionalInstructions, planOptionalTools, registerOptionalTools } from "./optional.js";
import { registerTools } from "./tools.js";

/** Must equal package.json "version" (checked by tests/version.test.ts). */
export const SERVER_VERSION = "0.4.0";

/** The local tools; the first line of the server `instructions` is the same in every mode. */
const LOCAL_INSTRUCTIONS = [
  "X Literature MCP gives read-only access to ONE local folder of PDF papers. No LLM, no semantic search; the local tools never use the network.",
  "Workflow: search_papers (find pages in the local corpus) -> get_paper_structure (outline, page flags, source_version) -> read_paper_pages (page text; follow `next` until null; pass cursor = next) -> render_paper_page (image of a page).",
  "Search covers only the indexed local text: 0 hits says nothing about the literature at large. Snippets, offsets and reference fields are extracted from the PDF text layer; verify formulas, tables, figures and two-column order on the rendered page.",
  "Results are one JSON object, delivered as structuredContent and as text.",
];

/** The last line when the optional feature is off. */
const DISCOVERY_OFF_NOTE =
  "Public paper discovery (arXiv, Crossref, OpenAlex) is off unless the user enabled it with X_LIT_DISCOVERY; when it is on, the next lines of these instructions say so and name the tools.";

/**
 * The server `instructions`. What the optional feature changes comes right after the first line: Codex
 * keeps the first 512 characters for deciding how to use a server, and with discovery switched on they
 * have to say so and say what leaves the machine.
 */
export function serverInstructions(optional: readonly string[]): string {
  return [LOCAL_INSTRUCTIONS[0], ...optional, ...LOCAL_INSTRUCTIONS.slice(1), ...(optional.length === 0 ? [DISCOVERY_OFF_NOTE] : [])].join("\n");
}

async function main(): Promise<void> {
  let library: Library;
  try {
    library = new Library(configFromEnv());
  } catch (error) {
    log(`startup failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }
  // The optional feature never stops the server or the local tools: a wrong setting is reported and ignored.
  const plan = planOptionalTools(process.env, library);
  for (const warning of plan.warnings) log(`optional features: ${warning}`);
  const server = new McpServer({ name: "x-literature", version: SERVER_VERSION }, { instructions: serverInstructions(optionalInstructions(plan.config)) });
  registerTools(server, library);
  const optional = registerOptionalTools(server, library, plan);
  await server.connect(new StdioServerTransport());
  log(
    `ready v${SERVER_VERSION} (pdf_root=${library.config.pdfRoot}, cache_dir=${library.config.cacheDir}, content_mode=${library.config.contentMode}${optional.length > 0 ? `, optional_tools=${optional.join(",")}` : ""})`,
  );
}

main().catch((error: unknown) => {
  log(`fatal: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  process.exit(1);
});
