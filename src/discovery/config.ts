/**
 * Settings of the optional public-discovery feature.
 *
 * It is off unless X_LIT_DISCOVERY names at least one provider; downloading open-access PDFs is off
 * unless X_LIT_OA_DOWNLOAD_DIR is set as well. A wrong value never stops the server or the seven local
 * tools: the feature is left off and a warning goes to stderr.
 *
 * Secrets: the only secret here is the OpenAlex key. It is read from the environment, sent to
 * api.openalex.org only, and never written to the cache, the results, the logs or the provenance files.
 */

import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative as relativePath, resolve, sep } from "node:path";

import { NETWORK_SOURCES, type NetworkSource } from "./types.js";

export interface DiscoveryConfig {
  /** network providers that may be called; empty = the server never opens a connection */
  network: NetworkSource[];
  /** contact address sent to Crossref only (its "polite pool"); whatever the user chose to send */
  mailto: string | null;
  /** OpenAlex API key, sent only to api.openalex.org */
  openalexKey: string | null;
  timeoutMs: number;
  /** directory of the response cache, or null when caching is off */
  cacheDir: string | null;
  baseUrls: Record<NetworkSource, string>;
  /** where open-access PDFs are saved; null = the download tool is not registered */
  downloadDir: string | null;
}

export const OFFICIAL_BASE_URLS: Record<NetworkSource, string> = {
  openalex: "https://api.openalex.org",
  crossref: "https://api.crossref.org",
  arxiv: "https://export.arxiv.org/api/query",
};

const OFF = new Set(["", "0", "false", "no", "off", "none"]);
const ON = new Set(["1", "true", "yes", "on", "all"]);
const DEFAULT_TIMEOUT_S = 20;

function read(env: NodeJS.ProcessEnv, suffix: string): string {
  return env[`X_LIT_${suffix}`]?.trim() ?? "";
}

/** Only a loopback address may replace an official endpoint (used by the tests; never a public host). */
function loopbackBaseUrl(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
  if (!loopback || url.protocol !== "http:" || url.search !== "" || url.hash !== "") return null;
  return url.toString().replace(/\/+$/u, "");
}

const samePath = (a: string, b: string): boolean => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);

/**
 * A path as the file system names it: junctions, symbolic links and short (8.3) names resolved for every part
 * that exists, the rest kept as given. It throws for nothing. A download folder does not exist until the first
 * download, so the nearest existing ancestor is resolved and the remainder appended.
 *
 * Two spellings of one folder must compare equal wherever folders are compared: the library lists files from
 * the real path of X_LIT_PDF_ROOT, while the settings hold the path as configured. On a Windows machine whose
 * temporary folder has a short name (a continuous-integration runner) the two differ, and a downloaded paper
 * was reported as "not indexed" although it had just been saved into the library.
 */
export function canonicalPath(path: string): string {
  let current = resolve(path);
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(current);
      return tail.length === 0 ? real : join(real, ...tail);
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(path);
      tail.unshift(basename(current));
      current = parent;
    }
  }
}

export interface ParseOptions {
  /** the library cache folder (X_LIT_CACHE_DIR); the response cache goes into a subfolder of it */
  libraryCacheDir: string;
  /** X_LIT_PDF_ROOT, to refuse a download folder that is the PDF folder itself */
  pdfRoot?: string;
}

export function parseDiscoveryConfig(env: NodeJS.ProcessEnv, options: ParseOptions | string): { config: DiscoveryConfig; warnings: string[] } {
  const opts: ParseOptions = typeof options === "string" ? { libraryCacheDir: options } : options;
  const warnings: string[] = [];
  const network: NetworkSource[] = [];
  const rawProviders = read(env, "DISCOVERY");
  if (rawProviders !== "" && !OFF.has(rawProviders.toLowerCase())) {
    const names = ON.has(rawProviders.toLowerCase()) ? [...NETWORK_SOURCES] : rawProviders.toLowerCase().split(/[,\s]+/u).filter(Boolean);
    for (const name of names) {
      if ((NETWORK_SOURCES as readonly string[]).includes(name)) {
        if (!network.includes(name as NetworkSource)) network.push(name as NetworkSource);
      } else {
        warnings.push(`X_LIT_DISCOVERY: unknown provider "${name}" ignored (known: ${NETWORK_SOURCES.join(", ")})`);
      }
    }
  }

  const mailto = read(env, "DISCOVERY_MAILTO");
  const mailtoOk = mailto === "" || /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(mailto);
  if (!mailtoOk) warnings.push("X_LIT_DISCOVERY_MAILTO does not look like an email address; ignored");

  const timeoutRaw = read(env, "DISCOVERY_TIMEOUT_S");
  let timeoutS = DEFAULT_TIMEOUT_S;
  if (timeoutRaw !== "") {
    timeoutS = Number(timeoutRaw);
    if (!(timeoutS >= 1 && timeoutS <= 120)) {
      warnings.push(`X_LIT_DISCOVERY_TIMEOUT_S must be 1-120 (got: ${timeoutRaw}); using ${DEFAULT_TIMEOUT_S}`);
      timeoutS = DEFAULT_TIMEOUT_S;
    }
  }

  const cacheRaw = read(env, "DISCOVERY_CACHE").toLowerCase();
  let cacheDir: string | null = join(opts.libraryCacheDir, "discovery");
  if (cacheRaw !== "") {
    if (OFF.has(cacheRaw)) cacheDir = null;
    else if (isAbsolute(cacheRaw)) cacheDir = resolve(cacheRaw);
    else warnings.push("X_LIT_DISCOVERY_CACHE must be an absolute path or 0 (off); using the default location");
  }

  const baseUrls: Record<NetworkSource, string> = { ...OFFICIAL_BASE_URLS };
  const endpointsRaw = read(env, "DISCOVERY_BASE_URLS");
  if (endpointsRaw !== "") {
    try {
      const parsed: unknown = JSON.parse(endpointsRaw);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (!(NETWORK_SOURCES as readonly string[]).includes(name) || typeof value !== "string") {
            warnings.push(`X_LIT_DISCOVERY_BASE_URLS: entry "${name}" ignored`);
            continue;
          }
          const url = loopbackBaseUrl(value);
          if (url === null) warnings.push(`X_LIT_DISCOVERY_BASE_URLS: "${name}" must be an http://127.0.0.1[:port] address; ignored`);
          else baseUrls[name as NetworkSource] = url;
        }
      } else {
        warnings.push("X_LIT_DISCOVERY_BASE_URLS must be a JSON object; ignored");
      }
    } catch {
      warnings.push("X_LIT_DISCOVERY_BASE_URLS is not valid JSON; ignored");
    }
  }

  const downloadRaw = read(env, "OA_DOWNLOAD_DIR");
  let downloadDir: string | null = null;
  if (downloadRaw !== "") {
    // compared as the file system names the folders, so that another spelling of the PDF folder or of the cache
    // folder (a junction, a symbolic link, a short name) is refused as well
    const downloadReal = canonicalPath(downloadRaw);
    const pdfRootReal = opts.pdfRoot !== undefined ? canonicalPath(opts.pdfRoot) : undefined;
    const cacheReal = cacheDir !== null ? canonicalPath(cacheDir) : undefined;
    if (!isAbsolute(downloadRaw)) warnings.push("X_LIT_OA_DOWNLOAD_DIR must be an absolute path; downloading open-access PDFs is left off");
    else if (network.length === 0) warnings.push("X_LIT_OA_DOWNLOAD_DIR is ignored: it needs X_LIT_DISCOVERY (a provider to look the paper up)");
    else if (pdfRootReal !== undefined && samePath(downloadReal, pdfRootReal)) {
      warnings.push("X_LIT_OA_DOWNLOAD_DIR must not be the PDF folder itself; use a subfolder of it, or a folder outside the library; downloading is left off");
    } else if (cacheReal !== undefined && isInside(downloadReal, cacheReal)) {
      warnings.push("X_LIT_OA_DOWNLOAD_DIR must not contain the cache folder; downloading open-access PDFs is left off");
    } else if (cacheReal !== undefined && isInside(cacheReal, downloadReal)) {
      warnings.push("X_LIT_OA_DOWNLOAD_DIR must not be inside the cache folder; downloading open-access PDFs is left off");
    } else downloadDir = resolve(downloadRaw);
  }

  const key = read(env, "OPENALEX_KEY");
  return {
    config: {
      network,
      mailto: mailto !== "" && mailtoOk ? mailto : null,
      openalexKey: key !== "" ? key : null,
      timeoutMs: Math.round(timeoutS * 1000),
      cacheDir,
      baseUrls,
      downloadDir,
    },
    warnings,
  };
}

/** whether `candidate` is `root` itself or lies below it (case-insensitive on Windows, like the file system) */
export function isInside(root: string, candidate: string): boolean {
  const rel = relativePath(resolve(root), resolve(candidate));
  if (rel === "") return true;
  const first = (process.platform === "win32" ? rel.toLowerCase() : rel).split(sep)[0];
  return first !== ".." && !isAbsolute(rel);
}
