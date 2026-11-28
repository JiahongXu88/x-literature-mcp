/**
 * The optional public-discovery tools (network), wired to the server.
 *
 * Planning and registration are two steps so that the server can state in its `instructions` what it
 * will actually offer: nothing at all unless X_LIT_DISCOVERY names a provider.
 *
 * A wrong setting never stops the server or the seven local tools: the feature is left off (or the
 * part that needs the setting) and a warning goes to stderr.
 */

import type { McpServer } from "@modelcontextprotocol/server";

import type { Library } from "./library.js";
import { createDiscovery, type DiscoveryDeps } from "./discovery/aggregate.js";
import { parseDiscoveryConfig, type DiscoveryConfig } from "./discovery/config.js";
import { createIngest } from "./discovery/ingest.js";
import { DOWNLOAD_TOOL, LOOKUP_TOOLS, registerDiscoveryTools } from "./discovery/tools.js";
import { Encoder, run } from "./tools.js";

export const OPTIONAL_LOOKUP_TOOLS: readonly string[] = LOOKUP_TOOLS;
export const OPTIONAL_DOWNLOAD_TOOL = DOWNLOAD_TOOL;

export interface OptionalPlan {
  config: DiscoveryConfig;
  warnings: string[];
}

/** Reads the optional settings; never throws. */
export function planOptionalTools(env: NodeJS.ProcessEnv, library: Library): OptionalPlan {
  const { config, warnings } = parseDiscoveryConfig(env, { libraryCacheDir: library.config.cacheDir, pdfRoot: library.config.pdfRoot });
  return { config, warnings };
}

/**
 * Lines for the server `instructions` when discovery is on; none when it is off. The first line is the
 * one a host must not cut: what is switched on, which tools send something, and what may not be sent.
 */
export function optionalInstructions(config: DiscoveryConfig): string[] {
  if (config.network.length === 0) return [];
  const lines = [
    `Public discovery is ENABLED (${config.network.join(", ")}): ${LOOKUP_TOOLS.join(", ")} send only the arguments you pass to those public APIs; never pass text of unpublished manuscripts. Each source reports its own status: no_results is an answer; rate_limited, timeout, network_error, http_error and not_covered are not. Results are the metadata of the databases, not the whole literature and not the full text; counts are what a database indexes, never the true number of publications; a resource link is not proof that the code or data behind it is released or open source.`,
  ];
  if (config.downloadDir !== null) {
    lines.push(
      `${DOWNLOAD_TOOL} saves one open-access PDF per call into the download directory and reports full_text.state: verified_pdf means saved and checked, indexed means the local tools can read it now (the download folder is inside X_LIT_PDF_ROOT); otherwise move the file into the PDF folder and call refresh_index. It only takes copies a source declares open; no_open_access and forbidden are answers, not failures to work around.`,
    );
  }
  return lines;
}

/** What a test may replace: the HTTP client of the metadata gateway, the transport and resolver of the downloader, the cache, the clock. */
export type OptionalDeps = Pick<DiscoveryDeps, "httpEnv" | "downloadEnv" | "cache" | "now">;

/** Registers the optional tools of the plan; returns their names (empty when discovery is off). */
export function registerOptionalTools(server: McpServer, library: Library, plan: OptionalPlan, deps: OptionalDeps = {}): string[] {
  const cfg = plan.config;
  if (cfg.network.length === 0) return [];
  const discovery = createDiscovery({
    cfg,
    ...deps,
    // a download folder inside the PDF folder makes saved PDFs part of the library; elsewhere nothing is indexed
    ingest: cfg.downloadDir !== null ? createIngest(library, cfg.downloadDir) : null,
  });
  return registerDiscoveryTools(server, {
    encoder: new Encoder(library.config.contentMode, () => server.server.getNegotiatedProtocolVersion?.()),
    run,
    discovery,
    cfg,
  });
}
