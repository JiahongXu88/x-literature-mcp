/**
 * Downloads one open-access PDF at a time into the directory the user named for it (the only place
 * besides the cache where this server writes).
 *
 * What it will and will not do:
 *  - only https addresses on the default port, on named public hosts: no IP literals, no loopback,
 *    private, link-local or multicast addresses (that includes cloud metadata services), no
 *    credentials in the URL; every redirect hop is checked again;
 *  - the addresses that passed the check are the addresses the connection uses: the validated list
 *    is handed to the socket as its resolver, so the name is not looked up a second time (no window
 *    for a name that resolves to a public address first and to an internal one later);
 *  - one deadline per attempt that covers name resolution, the connection, the headers and the whole
 *    body (a server that stalls is cut off, not waited for);
 *  - one request per address, one download at a time, at least three seconds apart; no automatic retry;
 *  - identifies itself honestly (no browser impersonation): a site that refuses non-browser clients
 *    is reported as `forbidden`, not circumvented;
 *  - saves nothing that is not a complete PDF: the file must start with `%PDF-` (within the first
 *    kilobyte) and end with the `%%EOF` marker, must be as long as the server announced, and is at
 *    most MAX_PDF_BYTES;
 *  - never replaces an existing file: the verified file is published under its final name in one step
 *    that fails if the name is taken; same bytes already there → `already_saved`; a different file of
 *    that name → the new file gets a hash suffix (or nothing is written).
 *
 * Which addresses are offered is decided by the providers (they report the copies that a source
 * declares open); this module only carries out the transfer and refuses unsafe targets.
 */

import { createHash, randomBytes } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { link, mkdir, open, readFile, rename, stat, unlink, type FileHandle } from "node:fs/promises";
import { type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";

import { errorCode, publishMemo } from "../store.js";
import { USER_AGENT } from "./http.js";
import type { OaSource } from "./types.js";

export const MAX_PDF_BYTES = 80 * 1024 * 1024;
export const DOWNLOAD_TIMEOUT_MS = 120_000;
/** longest a name may take to resolve; the OS resolver itself cannot be interrupted, so the wait is simply given up */
export const RESOLVE_TIMEOUT_MS = 10_000;
export const MAX_REDIRECTS = 5;
export const MAX_ATTEMPTS = 3;
/** one download at a time, never closer together than this (arXiv asks for at least 3 seconds) */
export const MIN_DOWNLOAD_INTERVAL_MS = 3000;
const HEAD_BYTES = 1024;
const TAIL_BYTES = 4096;

export type DownloadState =
  | "ok"
  | "not_found"
  | "forbidden"
  | "rate_limited"
  | "timeout"
  | "network_error"
  | "http_error"
  | "not_a_pdf"
  | "truncated"
  | "too_large"
  | "unsafe_host"
  | "name_conflict"
  | "write_failed";

export interface Attempt {
  url: string;
  host: string;
  status: DownloadState;
  http_status: number | null;
  /** what happened, in one sentence; set unless the status is ok */
  message?: string;
  /** redirects that were followed, in order */
  via?: string[];
}

/** What a file must satisfy before it is published; every item is checked on the saved bytes. */
export interface Verification {
  pdf_header: boolean;
  eof_marker: boolean;
  /** false when fewer bytes arrived than announced; null when the server announced nothing */
  content_length_match: boolean | null;
  /** true when a sidecar `<file>.source.json` with the origin was written next to the PDF */
  provenance_written: boolean;
  /** how the file got its final name: `link` (fails if the name is taken), or `rename` after a check (file systems without hard links) */
  published_by: "link" | "rename";
}

export interface SavedPdf {
  file: string;
  name: string;
  bytes: number;
  sha256: string;
  /** the address that was offered */
  url: string;
  /** the address that finally served the bytes (after redirects) */
  final_url: string;
  redirects: string[];
  /** host of the offered address */
  host: string;
  seconds: number;
  retrieved_at: string;
  content_type: string | null;
  copy: OaSource;
  verification: Verification;
}

export interface ExistingPdf {
  file: string;
  name: string;
  bytes: number;
  /** true when the bytes on disk are the same as the ones just downloaded, or a provenance file with their hash is present */
  verified: boolean;
  /** the provenance file next to it, when there is one */
  provenance: Provenance | null;
}

export interface DownloadOutcome {
  state: "ok" | "already_saved" | "failed";
  attempts: Attempt[];
  saved: SavedPdf | null;
  existing: ExistingPdf | null;
  /** why no further address was tried (only when state is failed or already_saved) */
  stop_reason?: string;
}

export interface WireResponse {
  status: number;
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
}

/**
 * One GET request. `lookup` is the resolver the connection must use (the validated addresses);
 * `signal` ends the attempt (connection or body) when the deadline passes.
 */
export type Transport = (url: string, headers: Record<string, string>, lookup: LookupFunction, signal: AbortSignal) => Promise<WireResponse>;

export interface DownloadEnv {
  transport?: Transport;
  /** names to addresses; the default is the system resolver */
  lookup?: (hostname: string) => Promise<string[]>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** the size limit in bytes (MAX_PDF_BYTES unless a test needs a small one) */
  maxBytes?: number;
}

/** What the downloader needs to know about the paper to write the provenance file. */
export interface PaperIdentity {
  title: string;
  year: number | null;
  dois: string[];
  arxiv_id: string | null;
  openalex_id: string | null;
}

/** Where a saved PDF came from. Unknown licence and version are the string "unknown", never a guess. */
export interface Provenance {
  format: 1;
  tool: "x-literature-mcp";
  retrieved_at: string;
  url: string;
  final_url: string;
  redirects: string[];
  sha256: string;
  bytes: number;
  content_type: string | null;
  license: string;
  version: string;
  declared_by: OaSource["source"];
  title: string;
  year: number | null;
  ids: { doi: string[]; arxiv_id: string | null; openalex_id: string | null };
  note: string;
}

export const PROVENANCE_SUFFIX = ".source.json";
const PROVENANCE_NOTE = "license and version are what the source declares about the copy; check the file itself before you rely on them or share it";

const DEFAULT_LOOKUP = async (hostname: string): Promise<string[]> => (await dnsLookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);

const abortReason = (signal: AbortSignal): Error => (signal.reason instanceof Error ? signal.reason : new DOMException("The operation was aborted", "AbortError"));

/** The promise, or a rejection as soon as `signal` is aborted (for waits that cannot be interrupted themselves). */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortReason(signal));
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => resolve(value),
      (error) => reject(error),
    ).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

// ------------------------------------------------------------------ addresses

export type AddressClass = "public" | "private" | "invalid";

function ipv4Class(address: string): AddressClass {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return "invalid";
  const [a = 0, b = 0, c = 0] = parts;
  if (a === 0 || a === 10 || a === 127) return "private";
  if (a === 100 && b >= 64 && b <= 127) return "private"; // shared address space
  if (a === 169 && b === 254) return "private"; // link-local (169.254.169.254 is the cloud metadata service)
  if (a === 172 && b >= 16 && b <= 31) return "private";
  if (a === 192 && (b === 168 || b === 0)) return "private";
  if (a === 198 && (b === 18 || b === 19 || b === 51)) return "private";
  if (a === 203 && b === 0 && c === 113) return "private";
  if (a >= 224) return "private"; // multicast, reserved, broadcast
  return "public";
}

/** The 16 bytes of an IPv6 address, or null when the text is not one (a zone id is not allowed here). */
function ipv6Bytes(text: string): number[] | null {
  let s = text.toLowerCase();
  if (s.includes(".")) {
    const lastColon = s.lastIndexOf(":");
    const v4 = s.slice(lastColon + 1).split(".").map(Number);
    if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    s = `${s.slice(0, lastColon + 1)}${((v4[0]! << 8) | v4[1]!).toString(16)}:${((v4[2]! << 8) | v4[3]!).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - left.length - right.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  const groups = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
  const bytes: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/u.test(group)) return null;
    const value = Number.parseInt(group, 16);
    bytes.push(value >> 8, value & 0xff);
  }
  return bytes;
}

/** Whether an IP address belongs to the public internet ("invalid" when the text is not an address). */
export function classifyAddress(address: string): AddressClass {
  const family = isIP(address);
  if (family === 4) return ipv4Class(address);
  if (family !== 6) return "invalid";
  const bytes = ipv6Bytes(address);
  if (bytes === null) return "invalid";
  const first = bytes[0]!;
  const second = bytes[1]!;
  const embeddedV4 = (at: number): AddressClass => ipv4Class(bytes.slice(at, at + 4).join("."));
  // Addresses that carry an IPv4 address reach that IPv4 host, so they are judged by it:
  //   ::a.b.c.d        IPv4-compatible (deprecated; "::" and "::1" are loopback/unspecified)
  //   ::ffff:a.b.c.d   IPv4-mapped (what a dual-stack socket or resolver hands out for an IPv4 host)
  //   ::ffff:0:a.b.c.d IPv4-translated (SIIT)
  //   64:ff9b::a.b.c.d NAT64, well-known prefix (RFC 6052)  //   2002:a.b.c.d::   6to4
  const zeros = (from: number, to: number): boolean => bytes.slice(from, to).every((b) => b === 0);
  if (zeros(0, 10) && bytes[10] === 0 && bytes[11] === 0) {
    if (zeros(12, 16) || (bytes[15] === 1 && zeros(12, 15))) return "private";
    return embeddedV4(12);
  }
  if (zeros(0, 10) && bytes[10] === 0xff && bytes[11] === 0xff) return embeddedV4(12);
  if (zeros(0, 8) && bytes[8] === 0xff && bytes[9] === 0xff && bytes[10] === 0 && bytes[11] === 0) return embeddedV4(12);
  //   64:ff9b::/96      (the prefix is the groups 0064:ff9b, i.e. bytes 1 to 3)
  if (bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b) {
    if (zeros(4, 12)) return embeddedV4(12);
    // the local-use prefix 64:ff9b:1::/48 (RFC 8215) puts the IPv4 address elsewhere: refused as a whole
    if (bytes[4] === 0 && bytes[5] === 1) return "private";
  }
  if (first === 0x20 && second === 0x02) return embeddedV4(2);
  if (first === 0x20 && second === 0x01 && bytes[2] === 0 && bytes[3] === 0) return "private"; // Teredo (tunnels to an IPv4 address)
  if ((first & 0xfe) === 0xfc) return "private"; // unique local
  if (first === 0xfe && (second & 0xc0) === 0x80) return "private"; // link-local
  if (first === 0xfe && (second & 0xc0) === 0xc0) return "private"; // site-local (deprecated)
  if (first === 0xff) return "private"; // multicast
  return "public";
}

export type HostCheck = { ok: true; addresses: string[] } | { ok: false; reason: string };

/** A download target must be a named host of the public internet, and every address it resolves to must be public. */
export async function checkHost(hostname: string, resolve: (hostname: string) => Promise<string[]>): Promise<HostCheck> {
  const host = hostname.replace(/^\[|\]$/gu, "").replace(/\.$/u, "").toLowerCase();
  if (host === "") return { ok: false, reason: "the address has no host name" };
  if (isIP(host) !== 0) return { ok: false, reason: `downloads are not made from IP-literal hosts (${host}); only from named hosts` };
  if (!host.includes(".") || /\.(?:local|internal|localhost|arpa|home|lan)$/u.test(host)) {
    return { ok: false, reason: `${host} is not a public host name` };
  }
  let addresses: string[];
  try {
    addresses = await resolve(host);
  } catch (error) {
    const code = error instanceof Error ? (error as { code?: unknown }).code : undefined;
    return { ok: false, reason: `cannot resolve ${host}: ${typeof code === "string" ? code : error instanceof Error ? error.message : String(error)}` };
  }
  const classes = addresses.map((address) => ({ address, cls: classifyAddress(address) }));
  // ONE non-public address is enough to refuse: the connection may pick any of the addresses
  const bad = classes.find((entry) => entry.cls !== "public");
  if (bad !== undefined) {
    return { ok: false, reason: `${host} resolves to ${bad.cls === "private" ? "a non-public address" : "an address that is not understood"} (${bad.address}); downloads stay on the public internet` };
  }
  if (classes.length === 0) return { ok: false, reason: `cannot resolve ${host}: no address` };
  return { ok: true, addresses: [...new Set(addresses)] };
}

/** The resolver handed to the socket: it can only answer with the addresses that passed the check. */
export function pinnedLookup(addresses: string[]): LookupFunction {
  const list = addresses.map((address) => ({ address, family: isIP(address) }));
  return (_hostname, options, callback) => {
    if (typeof options === "object" && options !== null && options.all === true) callback(null, list);
    else callback(null, list[0]!.address, list[0]!.family);
  };
}

/** The address as it is requested: https on the default port, no credentials. `http:` is upgraded to `https:`. */
export function normalizeTarget(raw: string): { ok: true; url: string; host: string; upgraded: boolean } | { ok: false; reason: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "not a URL" };
  }
  if (url.username !== "" || url.password !== "") return { ok: false, reason: "addresses with credentials are not followed" };
  const upgraded = url.protocol === "http:";
  if (upgraded) url.protocol = "https:";
  if (url.protocol !== "https:") return { ok: false, reason: `only https addresses are followed (not ${url.protocol.replace(/:$/u, "")})` };
  if (url.port !== "" && url.port !== "443") return { ok: false, reason: `only the default https port is used (not port ${url.port})` };
  return { ok: true, url: url.toString(), host: url.hostname, upgraded };
}

// ------------------------------------------------------------------ file names

export function slug(text: string, max: number): string {
  const s = text
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .toLowerCase();
  return [...s].slice(0, max).join("").replace(/-+$/u, "") || "untitled";
}

/** A stable file name for one paper: year, a short title, and the DOI suffix, the arXiv id or the OpenAlex id. */
export function paperFileName(record: { title: string; year: number | null }, ids: { dois: string[]; arxiv_id: string | null; openalex_id: string | null }): string {
  const published = ids.dois.find((d) => !/^10\.48550\//iu.test(d)) ?? ids.dois[0] ?? null;
  const tailText = published
    ? published.replace(/^10\.\d{4,9}\//iu, "")
    : ids.arxiv_id
      ? `arxiv-${ids.arxiv_id}`
      : ids.openalex_id
        ? ids.openalex_id.toLowerCase()
        : createHash("sha256").update(record.title.normalize("NFKC").toLowerCase()).digest("hex").slice(0, 12);
  const tail = [...tailText.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/gu, "").toLowerCase()].slice(0, 40).join("");
  return `${record.year ?? "nd"}_${slug(record.title, 60)}_${tail}.pdf`;
}

/** device names Windows treats specially: a file of that name cannot be written or read normally */
const WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\..*)?$/iu;

/**
 * Defence in depth: a name may not contain a separator, a dot at the start, or anything but letters,
 * digits, `-`, `_` and one `.pdf`; nor be a Windows device name.
 */
export function safeName(name: string): string | null {
  const cleaned = name.normalize("NFKC").replace(/[^\p{L}\p{N}._-]+/gu, "_");
  if (cleaned === "" || cleaned.startsWith(".") || !/\.pdf$/iu.test(cleaned)) return null;
  if (cleaned.replace(/\.pdf$/iu, "").includes(".")) return null;
  if (WINDOWS_DEVICE_NAME.test(cleaned)) return null;
  return cleaned;
}

export const provenancePath = (file: string): string => `${file}${PROVENANCE_SUFFIX}`;

export async function readProvenance(file: string): Promise<Provenance | null> {
  try {
    const value = JSON.parse(await readFile(provenancePath(file), "utf8")) as Partial<Provenance>;
    if (value.format !== 1 || typeof value.sha256 !== "string" || typeof value.url !== "string") return null;
    return value as Provenance;
  } catch {
    return null;
  }
}

/** A provenance file is written the same way as every file of this server: temporary file, then rename. */
async function writeProvenance(file: string, provenance: Provenance): Promise<boolean> {
  try {
    return (await publishMemo(provenancePath(file), JSON.stringify(provenance, null, 1))) !== "failed";
  } catch {
    return false;
  }
}

async function sha256OfFile(file: string): Promise<string | null> {
  try {
    return createHash("sha256").update(await readFile(file)).digest("hex");
  } catch {
    return null;
  }
}

/**
 * Gives the verified part file its final name WITHOUT ever replacing a file that is there.
 *
 * A hard link appears at once and fails when the name is taken, so there is no moment at which an
 * existing file could be overwritten. File systems without hard links (some network and removable
 * drives) get the second-best step: check that the name is free, then rename.
 */
export type PublishNewResult = { state: "published"; by: "link" | "rename" } | { state: "exists" } | { state: "failed" };

export async function publishNew(partPath: string, finalFile: string): Promise<PublishNewResult> {
  const dropPart = (): Promise<void> => unlink(partPath).catch(() => undefined);
  const taken = async (): Promise<PublishNewResult> => ((await stat(finalFile).catch(() => null)) !== null ? { state: "exists" } : { state: "failed" });
  try {
    await link(partPath, finalFile);
    await dropPart();
    return { state: "published", by: "link" };
  } catch (error) {
    const code = errorCode(error);
    if (code === "EEXIST") {
      await dropPart();
      return { state: "exists" };
    }
    // "this file system does not link" (the code differs by platform): try the second-best step below;
    // anything else is a real failure, and the part file goes
    if (!NO_LINK_CODES.has(code ?? "")) {
      await dropPart();
      return { state: "failed" };
    }
  }
  if ((await stat(finalFile).catch(() => null)) !== null) {
    await dropPart();
    return { state: "exists" };
  }
  try {
    await rename(partPath, finalFile);
    return { state: "published", by: "rename" };
  } catch {
    await dropPart();
    return taken();
  }
}
/** what "this file system does not support hard links" is reported as (network and removable drives) */
const NO_LINK_CODES = new Set(["EPERM", "EACCES", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EINVAL", "EMLINK", "EUNKNOWN"]);

// ------------------------------------------------------------------ transport

/**
 * The transport of the server: `node:https` with the validated addresses pinned as the resolver,
 * the certificate checked against the host name as usual, and the caller's deadline signal.
 * (`requestFn` is a parameter so that tests can run the same code over plain http on loopback.)
 */
export function httpsTransport(requestFn: typeof httpsRequest = httpsRequest): Transport {
  return (url, headers, lookup, signal) =>
    new Promise<WireResponse>((resolve, reject) => {
      if (signal.aborted) {
        reject(abortReason(signal));
        return;
      }
      const req = requestFn(url, { method: "GET", headers, lookup, signal }, (message) => {
        const response = message as IncomingMessage;
        const out = new Headers();
        for (const [name, value] of Object.entries(response.headers)) {
          if (typeof value === "string") out.set(name, value);
          else if (Array.isArray(value)) for (const item of value) out.append(name, item);
        }
        resolve({ status: response.statusCode ?? 0, headers: out, body: Readable.toWeb(response) as ReadableStream<Uint8Array> });
      });
      req.on("error", reject);
      req.end();
    });
}

// ------------------------------------------------------------------ the downloader

type FetchStep =
  | { kind: "failed"; status: DownloadState; http_status: number | null; message: string }
  | { kind: "open"; response: WireResponse; url: string; host: string; redirects: string[] };

const REQUEST_HEADERS = { accept: "application/pdf,*/*;q=0.8", "user-agent": USER_AGENT } as const;

function statusOfHttpStatus(status: number): DownloadState {
  if (status === 404 || status === 410) return "not_found";
  if (status === 401 || status === 403) return "forbidden";
  if (status === 429) return "rate_limited";
  return "http_error";
}

async function cancelBody(response: WireResponse): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

function networkFailure(error: unknown, timeoutMs: number): { status: DownloadState; message: string } {
  const name = error instanceof Error ? error.name : "";
  if (name === "TimeoutError" || name === "AbortError") return { status: "timeout", message: `no complete answer within ${timeoutMs / 1000} seconds` };
  const cause = error instanceof Error ? (error.cause as { code?: unknown } | undefined) : undefined;
  const detail = typeof cause?.code === "string" ? cause.code : error instanceof Error ? error.message : String(error);
  return { status: "network_error", message: `cannot reach the host (${detail})` };
}

type Stored =
  | { ok: true; bytes: number; sha256: string; eofMarker: boolean; lengthMatch: boolean | null }
  | { ok: false; status: DownloadState; message: string };

/** file-system errors while saving: the answer was fine, the disk was not */
const WRITE_ERROR_CODES = new Set(["EACCES", "EPERM", "ENOSPC", "EROFS", "ENOENT", "ENOTDIR", "EISDIR", "EMFILE", "EDQUOT", "EEXIST"]);

export class PdfDownloader {
  private readonly transport: Transport;
  private readonly lookup: (hostname: string) => Promise<string[]>;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxBytes: number;
  private queue: Promise<unknown> = Promise.resolve();
  private lastFinished: number | undefined;

  constructor(
    private readonly timeoutMs: number,
    env: DownloadEnv = {},
  ) {
    this.transport = env.transport ?? httpsTransport();
    this.lookup = env.lookup ?? DEFAULT_LOOKUP;
    this.now = env.now ?? (() => Date.now());
    this.sleep = env.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.maxBytes = env.maxBytes ?? MAX_PDF_BYTES;
  }

  /**
   * Runs one attempt under one deadline. It covers the name resolution, the connection, the headers
   * and the whole body: the server process is told to stop when it is over, and the code here stops
   * waiting at the same moment even if a library call cannot be interrupted.
   */
  private async withDeadline<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new DOMException("The download deadline passed", "TimeoutError")), this.timeoutMs);
    try {
      return await run(controller.signal);
    } finally {
      clearTimeout(timer);
    }
  }

  /** One request to one address, following checked redirects; answers with the response or a failure. */
  private async request(entryUrl: string, attempt: Attempt, signal: AbortSignal): Promise<FetchStep> {
    let target = normalizeTarget(entryUrl);
    const via: string[] = [];
    for (let hop = 0; ; hop += 1) {
      if (!target.ok) return { kind: "failed", status: "unsafe_host", http_status: null, message: target.reason };
      let check: HostCheck;
      try {
        check = await abortable(checkHost(target.host, this.lookup), signal);
      } catch (error) {
        const failed = networkFailure(error, this.timeoutMs);
        return { kind: "failed", status: failed.status, http_status: null, message: `the name ${target.host}: ${failed.message}` };
      }
      if (!check.ok) return { kind: "failed", status: "unsafe_host", http_status: null, message: check.reason };
      if (hop > 0) via.push(target.url);
      attempt.via = via.length > 0 ? [...via] : undefined;
      let response: WireResponse;
      try {
        // the transport gets the signal (the real one stops the request); the race ends the wait even if it did not
        response = await abortable(this.transport(target.url, { ...REQUEST_HEADERS }, pinnedLookup(check.addresses), signal), signal);
      } catch (error) {
        const failed = networkFailure(error, this.timeoutMs);
        return { kind: "failed", status: failed.status, http_status: null, message: failed.message };
      }
      if (response.status >= 300 && response.status < 400) {
        await cancelBody(response);
        const location = response.headers.get("location");
        if (location === null) return { kind: "failed", status: "http_error", http_status: response.status, message: `${target.host} answered HTTP ${response.status} without a target` };
        if (hop >= MAX_REDIRECTS) return { kind: "failed", status: "http_error", http_status: response.status, message: `more than ${MAX_REDIRECTS} redirects` };
        let next: string;
        try {
          next = new URL(location, target.url).toString();
        } catch {
          return { kind: "failed", status: "http_error", http_status: response.status, message: `${target.host} sent an unusable redirect (${location.slice(0, 120)})` };
        }
        target = normalizeTarget(next);
        continue;
      }
      if (response.status !== 200) {
        await cancelBody(response);
        return { kind: "failed", status: statusOfHttpStatus(response.status), http_status: response.status, message: `${target.host} answered HTTP ${response.status}` };
      }
      return { kind: "open", response, url: target.url, host: target.host, redirects: via };
    }
  }

  /** Streams the body to `partPath`, checking the PDF signature first and the end-of-file marker last; the part file is removed when anything fails. */
  private async store(response: WireResponse, partPath: string, signal: AbortSignal): Promise<Stored> {
    if (response.body === null) return { ok: false, status: "not_a_pdf", message: "the answer is empty" };
    const reader = response.body.getReader();
    const hash = createHash("sha256");
    const declaredRaw = response.headers.get("content-length");
    const declared = declaredRaw !== null && /^\d+$/u.test(declaredRaw.trim()) ? Number(declaredRaw) : null;
    let handle: FileHandle | null = null;
    let pending: Buffer = Buffer.alloc(0);
    let tail: Buffer = Buffer.alloc(0);
    let total = 0;
    let started = false;
    let failed: { status: DownloadState; message: string } | null = null;
    const fail = (status: DownloadState, message: string): void => {
      failed = { status, message };
    };
    /** the next chunk, or a rejection the moment the deadline passes */
    const next = async (): Promise<ReadableStreamReadResult<Uint8Array>> => {
      if (signal.aborted) throw abortReason(signal);
      return abortable(reader.read(), signal);
    };
    try {
      for (;;) {
        const { done, value } = await next();
        if (done) break;
        if (value.byteLength === 0) continue;
        const chunk = Buffer.from(value as Uint8Array);
        if (!started) {
          pending = Buffer.concat([pending, chunk]);
          if (!pending.subarray(0, HEAD_BYTES).includes("%PDF-")) {
            if (pending.length < HEAD_BYTES) continue;
            fail("not_a_pdf", `the answer is not a PDF (content-type ${response.headers.get("content-type") ?? "unknown"}); most sites answer this way when a browser session is required`);
            break;
          }
          started = true;
          // the folder comes into being here, when a file is actually about to be written
          await mkdir(dirname(partPath), { recursive: true });
          handle = await open(partPath, "wx");
          hash.update(pending);
          total = pending.byteLength;
          tail = pending;
          await handle.write(pending);
          pending = Buffer.alloc(0);
          if (total > this.maxBytes) {
            fail("too_large", `the file is larger than ${Math.round(this.maxBytes / 1024 / 1024)} MB`);
            break;
          }
          continue;
        }
        hash.update(chunk);
        total += chunk.byteLength;
        if (total > this.maxBytes) {
          fail("too_large", `the file is larger than ${Math.round(this.maxBytes / 1024 / 1024)} MB`);
          break;
        }
        await handle!.write(chunk);
        tail = Buffer.concat([tail, chunk]).subarray(-TAIL_BYTES);
      }
      if (failed === null && !started) fail("not_a_pdf", "the answer is empty");
      if (failed === null) {
        const eofMarker = tail.includes("%%EOF");
        const lengthMatch = declared === null ? null : total === declared;
        if (!eofMarker) fail("truncated", "the file does not end with the PDF end-of-file marker (%%EOF): it was cut off or is not a complete PDF");
        else if (lengthMatch === false) fail("truncated", `the transfer ended early (${total} of ${declared} bytes)`);
      }
    } catch (error) {
      // a file-system error is a local problem (full, read-only, not a folder), not a network one
      const code = errorCode(error);
      if (WRITE_ERROR_CODES.has(code ?? "")) fail("write_failed", `the file could not be written into the download folder (${code})`);
      else {
        const caught = networkFailure(error, this.timeoutMs);
        fail(caught.status, caught.status === "timeout" ? caught.message : `the transfer was cut off: ${caught.message}`);
      }
    }
    // one exit path for success and every kind of failure: the handle is closed, the stream released, a failed file removed
    await reader.cancel().catch(() => undefined);
    if (handle !== null) await handle.close().catch(() => undefined);
    if (failed !== null) {
      await unlink(partPath).catch(() => undefined);
      return failed;
    }
    return { ok: true, bytes: total, sha256: hash.digest("hex"), eofMarker: true, lengthMatch: declared === null ? null : total === declared };
  }

  /** Downloads are serialized and paced; the work itself is `run`. */
  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    const result = this.queue.then(async () => {
      const earliest = this.lastFinished === undefined ? 0 : this.lastFinished + MIN_DOWNLOAD_INTERVAL_MS;
      const wait = earliest - this.now();
      if (wait > 0) await this.sleep(wait);
      try {
        return await run();
      } finally {
        this.lastFinished = this.now();
      }
    });
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /** An existing file of that name, with its provenance file when there is one. */
  private async alreadyThere(file: string): Promise<ExistingPdf | null> {
    const st = await stat(file).catch(() => null);
    if (st === null || !st.isFile()) return null;
    const provenance = await readProvenance(file);
    return { file, name: file.split(/[\\/]/u).pop() ?? file, bytes: st.size, verified: provenance !== null && provenance.bytes === st.size, provenance };
  }

  /**
   * Tries the offered copies in order until one is saved. An existing file is never replaced: the
   * same bytes → `already_saved`; a different file of that name → the new file gets a hash suffix.
   */
  save(copies: OaSource[], dir: string, fileName: string, paper: PaperIdentity): Promise<DownloadOutcome> {
    return this.exclusive(async () => {
      const empty: DownloadOutcome = { state: "failed", attempts: [], saved: null, existing: null };
      const safe = safeName(fileName);
      if (safe === null) return { ...empty, stop_reason: "refused: the file name is not a plain name" };
      const target = join(dir, safe);
      const present = await this.alreadyThere(target);
      if (present !== null && present.verified) {
        return { ...empty, state: "already_saved", existing: present, stop_reason: "a verified file of this name already exists" };
      }
      // the folder is created only when a file is about to be written into it, not for a request that is refused
      const outcome: DownloadOutcome = { state: "failed", attempts: [], saved: null, existing: null };
      const skipHosts = new Set<string>();
      for (const copy of copies) {
        if (outcome.attempts.length >= MAX_ATTEMPTS) break;
        const direct = copy.pdf_url ?? copy.url;
        if (direct === null) continue;
        const host = hostOfUrl(direct);
        if (host !== null && skipHosts.has(host)) continue;
        // the host this request goes to (the address actually fetched), not the copy's landing page
        const attempt: Attempt = { url: direct, host: host ?? copy.host ?? "", status: "http_error", http_status: null };
        outcome.attempts.push(attempt);
        const started = this.now();
        // one deadline for this address: resolution, connection, headers and body together
        const result = await this.withDeadline(async (signal) => {
          const step = await this.request(direct, attempt, signal);
          if (step.kind === "failed") {
            attempt.status = step.status;
            attempt.http_status = step.http_status;
            attempt.message = step.message;
            return { kind: "failed" as const, skipHost: step.status === "rate_limited" || step.status === "forbidden" };
          }
          const type = (step.response.headers.get("content-type") ?? "").toLowerCase();
          if (/\b(?:html|json|xml|xhtml)\b/u.test(type) && !/pdf/u.test(type)) {
            await cancelBody(step.response);
            attempt.status = "not_a_pdf";
            attempt.http_status = 200;
            attempt.message = `${step.host} answers with ${type.split(";")[0]}, not a PDF: the copy needs a browser session`;
            return { kind: "failed" as const, skipHost: true };
          }
          const declared = Number(step.response.headers.get("content-length"));
          if (Number.isFinite(declared) && declared > this.maxBytes) {
            await cancelBody(step.response);
            attempt.status = "too_large";
            attempt.http_status = 200;
            attempt.message = `the file is larger than ${Math.round(this.maxBytes / 1024 / 1024)} MB`;
            return { kind: "failed" as const, skipHost: false };
          }
          const partPath = join(dir, `.${safe}.${process.pid}.${randomBytes(4).toString("hex")}.part`);
          const stored = await this.store(step.response, partPath, signal);
          if (!stored.ok) {
            attempt.status = stored.status;
            attempt.http_status = 200;
            attempt.message = stored.message;
            return { kind: "failed" as const, skipHost: false };
          }
          return { kind: "stored" as const, stored, step, partPath, attempt, started };
        });
        if (result.kind === "failed") {
          if (result.skipHost && host !== null) skipHosts.add(host);
          continue;
        }
        const { stored, step, partPath } = result;
        // where the verified bytes go: the planned name, or (taken by a different file) the name with a hash suffix
        const sha8 = stored.sha256.slice(0, 8);
        const base = safe.replace(/\.pdf$/iu, "");
        const candidates = present === null ? [target] : [target, join(dir, `${base}-${sha8}.pdf`)];
        const retrievedAt = new Date(this.now()).toISOString();
        const provenance: Provenance = {
          format: 1,
          tool: "x-literature-mcp",
          retrieved_at: retrievedAt,
          url: result.attempt.url,
          final_url: step.url,
          redirects: step.redirects,
          sha256: stored.sha256,
          bytes: stored.bytes,
          content_type: step.response.headers.get("content-type"),
          license: copy.license ?? "unknown",
          version: copy.version ?? "unknown",
          declared_by: copy.source,
          title: paper.title,
          year: paper.year,
          ids: { doi: paper.dois, arxiv_id: paper.arxiv_id, openalex_id: paper.openalex_id },
          note: PROVENANCE_NOTE,
        };
        let finalFile: string | null = null;
        let existing: ExistingPdf | null = null;
        for (const candidate of candidates) {
          const there = candidate === target ? present : await this.alreadyThere(candidate);
          if (there === null) {
            finalFile = candidate;
            break;
          }
          // something is there: the same bytes are fine (already saved), anything else is left alone
          if ((there.verified && there.provenance?.sha256 === stored.sha256) || (await sha256OfFile(candidate)) === stored.sha256) {
            existing = { ...there, verified: true };
            break;
          }
        }
        if (existing !== null) {
          await unlink(partPath).catch(() => undefined);
          // a file that was there without its provenance record gets it now: the bytes are proven to be the same
          if (existing.provenance === null && (await writeProvenance(existing.file, provenance))) existing = { ...existing, provenance };
          return { ...outcome, state: "already_saved", existing, stop_reason: "the same file (same SHA-256) is already there" };
        }
        if (finalFile === null) {
          await unlink(partPath).catch(() => undefined);
          result.attempt.status = "name_conflict";
          result.attempt.http_status = 200;
          result.attempt.message = "files of this name and of the name with the hash suffix already exist with different content; nothing was written";
          continue;
        }
        const published = await publishNew(partPath, finalFile);
        const name = finalFile.split(/[\\/]/u).pop() ?? finalFile;
        if (published.state !== "published") {
          // the part file is gone (published, or removed by publishNew): nothing half-finished stays behind
          if (published.state === "exists") {
            // a file of that name appeared meanwhile: it is left exactly as it is
            const kept = await this.alreadyThere(finalFile);
            result.attempt.status = "ok";
            result.attempt.http_status = 200;
            return { ...outcome, state: "already_saved", existing: kept, stop_reason: "a file of this name was saved meanwhile and was not replaced" };
          }
          result.attempt.status = "write_failed";
          result.attempt.message = "the verified file could not be saved into the download folder";
          continue;
        }
        const provenanceWritten = await writeProvenance(finalFile, provenance);
        result.attempt.status = "ok";
        result.attempt.http_status = 200;
        return {
          ...outcome,
          state: "ok",
          saved: {
            file: finalFile,
            name,
            bytes: stored.bytes,
            sha256: stored.sha256,
            url: result.attempt.url,
            final_url: step.url,
            redirects: step.redirects,
            host: result.attempt.host,
            seconds: Math.round((this.now() - result.started) / 100) / 10,
            retrieved_at: retrievedAt,
            content_type: provenance.content_type,
            copy,
            verification: { pdf_header: true, eof_marker: stored.eofMarker, content_length_match: stored.lengthMatch, provenance_written: provenanceWritten, published_by: published.by },
          },
        };
      }
      if (outcome.state === "failed" && outcome.stop_reason === undefined) {
        outcome.stop_reason = outcome.attempts.length === 0 ? "no address was offered" : "no offered copy could be downloaded";
      }
      return outcome;
    });
  }
}

function hostOfUrl(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}
