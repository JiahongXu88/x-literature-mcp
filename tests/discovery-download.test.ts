/**
 * The open-access PDF download: who may be asked, what may be saved, and what the caller is told.
 *
 * Every test runs without the public network. The transfer is driven by a fake transport and a fake
 * resolver, except for a few tests that run the real request code against a loopback test server.
 * All addresses, names and files here are invented; no real paper is fetched.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo, LookupFunction } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { createDiscovery, type DiscoveryDeps, type Ingest } from "../src/discovery/aggregate.js";
import { parseDiscoveryConfig } from "../src/discovery/config.js";
import {
  MAX_ATTEMPTS,
  MAX_REDIRECTS,
  MIN_DOWNLOAD_INTERVAL_MS,
  PdfDownloader,
  checkHost,
  classifyAddress,
  httpsTransport,
  normalizeTarget,
  paperFileName,
  pinnedLookup,
  publishNew,
  readProvenance,
  safeName,
  slug,
  type Transport,
  type WireResponse,
} from "../src/discovery/download.js";
import type { HttpEnv } from "../src/discovery/http.js";
import { USER_AGENT } from "../src/discovery/http.js";
import type { OaSource } from "../src/discovery/types.js";

// ------------------------------------------------------------------ helpers

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

/** a complete-looking PDF: header at the very start, filler, end-of-file marker at the very end */
function pdfBytes(filler = 2048, marker = ""): Buffer {
  return Buffer.concat([Buffer.from(`%PDF-1.7\n%${marker}\xe2\xe3\xcf\xd3\n1 0 obj\n<< /Type /Catalog >>\nendobj\n`, "latin1"), Buffer.alloc(filler, 0x20), Buffer.from("\ntrailer\n<< /Size 2 >>\n%%EOF\n", "latin1")]);
}

const wire = (status: number, headers: Record<string, string>, body: Buffer | ReadableStream<Uint8Array> | null): WireResponse => ({
  status,
  headers: new Headers(headers),
  body: body === null ? null : Buffer.isBuffer(body) ? new Response(new Uint8Array(body)).body : body,
});

const PUBLIC: Record<string, string[]> = {
  "arxiv.org": ["128.84.21.199"],
  "repo.example": ["93.184.216.34", "2606:4700::6810:85e5"],
  "mirror.example": ["151.101.0.223"],
  "publisher.example": ["104.16.0.1"],
  "second.example": ["104.16.0.2"],
  "third.example": ["104.16.0.3"],
  "fourth.example": ["104.16.0.4"],
};

type Respond = (url: URL, headers: Record<string, string>) => WireResponse | Promise<WireResponse>;

/** a resolver that knows only `addresses`, and a transport that answers with `respond` */
function fakeNet(respond: Respond, addresses: Record<string, string[]> = PUBLIC): { transport: Transport; lookup: (hostname: string) => Promise<string[]>; seen: Array<{ url: string; headers: Record<string, string>; lookup: LookupFunction }> } {
  const seen: Array<{ url: string; headers: Record<string, string>; lookup: LookupFunction }> = [];
  return {
    seen,
    transport: async (url, headers, lookup) => {
      seen.push({ url, headers, lookup });
      return respond(new URL(url), headers);
    },
    lookup: async (hostname) => {
      const list = addresses[hostname];
      if (list === undefined) {
        const error = new Error(`getaddrinfo ENOTFOUND ${hostname}`) as NodeJS.ErrnoException;
        error.code = "ENOTFOUND";
        throw error;
      }
      return list;
    },
  };
}

/** the addresses a transport call was pinned to (what the socket may connect to) */
function pinnedAddresses(lookup: LookupFunction): Promise<string[]> {
  return new Promise<string[]>((resolve, reject) => {
    lookup("any-name-is-fine", { all: true }, (error, addresses) => (error ? reject(error) : resolve((addresses as Array<{ address: string }>).map((a) => a.address))));
  });
}

const copy = (pdf_url: string, host: string, extra: Partial<OaSource> = {}): OaSource => ({ url: pdf_url, pdf_url, license: null, version: null, host, source: "openalex", ...extra });
const paper = { title: "A study of tracking", year: 2021, dois: ["10.1000/w1"], arxiv_id: null, openalex_id: "W1" };
const listing = (dir: string): string[] => readdirSync(dir).sort();

function fakeClock(): { now: () => number; sleep: (ms: number) => Promise<void>; slept: number[]; t: number } {
  const clock = { t: 1_700_000_000_000, slept: [] as number[] };
  return { ...clock, now: () => clock.t, sleep: async (ms) => { clock.slept.push(ms); clock.t += ms; } };
}

const ARXIV_PDF = "https://arxiv.org/pdf/2101.00001v2";

// ------------------------------------------------------------------ addresses

describe("which addresses are public", () => {
  it("tells public IPv4 addresses from loopback, private, shared, link-local, reserved and multicast ones", () => {
    for (const address of ["8.8.8.8", "93.184.216.34", "151.101.0.223", "1.1.1.1", "100.63.255.255", "100.128.0.1", "172.15.255.255", "172.32.0.1", "192.169.0.1", "198.17.0.1", "198.20.0.1", "198.52.0.1", "203.0.114.1", "223.255.255.254"]) {
      expect(classifyAddress(address), address).toBe("public");
    }
    for (const address of ["0.0.0.0", "0.1.2.3", "10.0.0.1", "100.64.0.1", "100.127.255.254", "127.0.0.1", "169.254.0.1", "169.254.169.254", "172.16.0.1", "172.31.255.1", "192.168.1.1", "192.0.0.1", "192.0.2.1", "198.18.0.1", "198.19.255.255", "198.51.100.1", "203.0.113.1", "224.0.0.1", "239.1.1.1", "255.255.255.255"]) {
      expect(classifyAddress(address), address).toBe("private");
    }
    for (const text of ["", "not-an-ip", "999.1.1.1", "1.2.3", "1.2.3.4.5", "fe80::1%eth0", "::ffff:999.1.1.1"]) expect(classifyAddress(text), text).toBe("invalid");
  });

  it("reads IPv6: global unicast is public; loopback, unique-local, link-local, multicast and every tunnel to a private IPv4 address are not", () => {
    for (const address of ["2001:4860:4860::8888", "2606:4700::6810:85e5", "2a00:1450:4001:81b::200e", "64:ff9b::808:808", "2002:0808:0808::", "::ffff:808:808"]) {
      expect(classifyAddress(address), address).toBe("public");
    }
    for (const address of ["::", "::1", "fd00::1", "fc00::1", "fe80::1", "fec0::1", "ff02::1", "2001:0000:4136:e378:8000:63bf:3fff:fdd2", "::ffff:7f00:1", "::ffff:10.0.0.1", "0:0:0:0:0:ffff:127.0.0.1", "::ffff:a9fe:a9fe", "::ffff:100.100.100.200", "::a00:1", "::169.254.169.254", "::ffff:0:10.0.0.1", "64:ff9b::7f00:1", "64:ff9b::a9fe:a9fe", "64:ff9b:1::a00:1", "64:ff9b:1::808:808", "2002:7f00:0001::", "2002:c0a8:0101::"]) {
      expect(classifyAddress(address), address).toBe("private");
    }
    // the same forms carrying a public IPv4 address are public
    for (const address of ["::ffff:808:808", "0:0:0:0:0:ffff:8.8.8.8", "::ffff:0:808:808"]) expect(classifyAddress(address), address).toBe("public");
  });
});

describe("which hosts may be asked", () => {
  const resolve = async (hostname: string): Promise<string[]> => {
    const table: Record<string, string[]> = { "arxiv.org": ["128.84.21.199"], "rebind.example": ["10.0.0.5"], "mixed.example": ["93.184.216.34", "192.168.1.1"], "v6.example": ["fd00::1"], "xn--bcher-kva.example": ["1.1.1.1"] };
    const list = table[hostname];
    if (list === undefined) throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
    return list;
  };

  it("accepts a named host whose every address is public", async () => {
    expect(await checkHost("arxiv.org", resolve)).toEqual({ ok: true, addresses: ["128.84.21.199"] });
    expect(await checkHost("ARXIV.ORG", resolve)).toEqual({ ok: true, addresses: ["128.84.21.199"] });
    expect(await checkHost("arxiv.org.", resolve)).toEqual({ ok: true, addresses: ["128.84.21.199"] });
    expect(await checkHost("xn--bcher-kva.example", resolve)).toEqual({ ok: true, addresses: ["1.1.1.1"] });
  });

  it("refuses IP-literal hosts, names of the local network and names without a dot", async () => {
    for (const host of ["127.0.0.1", "169.254.169.254", "100.100.100.200", "8.8.8.8", "::1", "[::1]"]) {
      const check = await checkHost(host, resolve);
      expect(check.ok, host).toBe(false);
      if (!check.ok) expect(check.reason, host).toContain("IP-literal");
    }
    for (const host of ["localhost", "metadata", "printer.lan", "metadata.google.internal", "box.home", "x.local", "reverse.example.arpa", "myserver.localhost"]) {
      const check = await checkHost(host, resolve);
      expect(check.ok, host).toBe(false);
      if (!check.ok) expect(check.reason, host).toContain("not a public host name");
    }
    expect(await checkHost("", resolve)).toMatchObject({ ok: false });
  });

  it("refuses a name that resolves to a non-public address, and names that address", async () => {
    const rebinding = await checkHost("rebind.example", resolve);
    expect(rebinding).toEqual({ ok: false, reason: "rebind.example resolves to a non-public address (10.0.0.5); downloads stay on the public internet" });
    // one private address among public ones is enough to refuse the whole name
    const mixed = await checkHost("mixed.example", resolve);
    expect(mixed.ok).toBe(false);
    if (!mixed.ok) expect(mixed.reason).toContain("192.168.1.1");
    const v6 = await checkHost("v6.example", resolve);
    expect(v6.ok).toBe(false);
    if (!v6.ok) expect(v6.reason).toContain("fd00::1");
  });

  it("reports a name that cannot be resolved or has no address", async () => {
    const missing = await checkHost("nowhere.example", resolve);
    expect(missing).toEqual({ ok: false, reason: "cannot resolve nowhere.example: ENOTFOUND" });
    expect(await checkHost("empty.example", async () => [])).toEqual({ ok: false, reason: "cannot resolve empty.example: no address" });
  });

  it("hands the socket only the addresses that passed the check", async () => {
    const lookup = pinnedLookup(["93.184.216.34", "2606:4700::6810:85e5"]);
    expect(await pinnedAddresses(lookup)).toEqual(["93.184.216.34", "2606:4700::6810:85e5"]);
    expect(await pinnedAddresses(pinnedLookup(["128.84.21.199"]))).toEqual(["128.84.21.199"]);
    const single = await new Promise<unknown>((resolve) => lookup("whatever-name-is-asked", {}, (_error, address, family) => resolve([address, family])));
    expect(single).toEqual(["93.184.216.34", 4]);
  });

  it("requests https on the default port only, without credentials, and upgrades plain http", () => {
    expect(normalizeTarget(ARXIV_PDF)).toEqual({ ok: true, url: ARXIV_PDF, host: "arxiv.org", upgraded: false });
    expect(normalizeTarget("http://arxiv.org/pdf/2101.00001v2")).toEqual({ ok: true, url: ARXIV_PDF, host: "arxiv.org", upgraded: true });
    expect(normalizeTarget("https://arxiv.org:443/pdf/2101.00001v2?download=1")).toMatchObject({ ok: true, host: "arxiv.org", upgraded: false });
    for (const [address, reason] of [
      ["https://user:secret@publisher.example/a.pdf", "credentials"],
      ["ftp://arxiv.org/a.pdf", "only https"],
      ["file:///etc/passwd", "only https"],
      ["gopher://arxiv.org/a.pdf", "only https"],
      ["http://127.0.0.1:8080/a.pdf", "port 8080"],
      ["https://publisher.example:8443/a.pdf", "port 8443"],
      ["not a url", "not a URL"],
    ] as const) {
      expect(normalizeTarget(address), address).toEqual({ ok: false, reason: expect.stringContaining(reason) });
    }
  });
});

// ------------------------------------------------------------------ file names

describe("file names", () => {
  it("builds one stable, plain name per paper from year, title and an identifier", () => {
    expect(paperFileName({ title: "TrackFormer: tracking with transformers", year: 2021 }, { dois: ["10.1000/w1"], arxiv_id: null, openalex_id: "W1" })).toBe("2021_trackformer-tracking-with-transformers_w1.pdf");
    // the published DOI is preferred over the arXiv DOI
    expect(paperFileName({ title: "SORT", year: 2016 }, { dois: ["10.48550/arXiv.1602.00763", "10.1109/ICIP.2016.7533003"], arxiv_id: "1602.00763", openalex_id: null })).toBe("2016_sort_icip-2016-7533003.pdf");
    expect(paperFileName({ title: "SORT", year: null }, { dois: [], arxiv_id: "1602.00763", openalex_id: "W1" })).toBe("nd_sort_arxiv-1602-00763.pdf");
    expect(paperFileName({ title: "SORT", year: 2016 }, { dois: [], arxiv_id: null, openalex_id: "W2252355370" })).toBe("2016_sort_w2252355370.pdf");
    const noId = paperFileName({ title: "SORT", year: 2016 }, { dois: [], arxiv_id: null, openalex_id: null });
    expect(noId).toBe(`2016_sort_${createHash("sha256").update("sort").digest("hex").slice(0, 12)}.pdf`);
    expect(paperFileName({ title: "基于深度学习的多目标跟踪综述", year: 2021 }, { dois: ["10.1000/x"], arxiv_id: null, openalex_id: null })).toBe("2021_基于深度学习的多目标跟踪综述_x.pdf");
    // long titles and long DOI suffixes are cut; a cut title does not end with a dash
    const long = paperFileName({ title: "a".repeat(100), year: 2020 }, { dois: [`10.1000/${"b".repeat(80)}`], arxiv_id: null, openalex_id: null });
    expect(long).toBe(`2020_${"a".repeat(60)}_${"b".repeat(40)}.pdf`);
    expect(slug("Hello, world! ", 5)).toBe("hello");
    expect(slug("!!!", 10)).toBe("untitled");
  });

  it("accepts only plain names", () => {
    expect(safeName("2021_a-paper_w1.pdf")).toBe("2021_a-paper_w1.pdf");
    for (const name of ["../../etc/passwd.pdf", "..\\..\\x.pdf", ".hidden.pdf", "x.pdf.exe", "a.b.pdf", "no-extension", "", "CON.pdf", "nul.PDF", "com1.pdf", "LPT1.pdf", "aux.pdf"]) {
      expect(safeName(name), name).toBeNull();
    }
    // anything that is not a letter, digit, dash, underscore or the one ".pdf" becomes an underscore: no separator survives
    expect(safeName("a b:c.pdf")).toBe("a_b_c.pdf");
    expect(safeName("folder/x.pdf")).toBe("folder_x.pdf");
    expect(safeName("dir\\sub\\y.pdf")).toBe("dir_sub_y.pdf");
    expect(safeName("２０２１_論文_w１.pdf")).toBe("2021_論文_w1.pdf");
  });
});

// ------------------------------------------------------------------ the downloader

describe("the downloader", () => {
  it("saves a complete PDF under its name, with a provenance file, and nothing else", async () => {
    const pdf = pdfBytes();
    const net = fakeNet(() => wire(200, { "content-type": "application/pdf", "content-length": String(pdf.length) }, pdf));
    const dir = tempDir("x-lit-dl-");
    const clock = fakeClock();
    const downloader = new PdfDownloader(5000, { transport: net.transport, lookup: net.lookup, now: clock.now, sleep: clock.sleep });
    const out = await downloader.save([copy(ARXIV_PDF, "arxiv.org")], dir, "2021_a-study-of-tracking_w1.pdf", paper);
    expect(out.state).toBe("ok");
    expect(out.attempts).toEqual([{ url: ARXIV_PDF, host: "arxiv.org", status: "ok", http_status: 200 }]);
    expect(out.saved).toMatchObject({
      name: "2021_a-study-of-tracking_w1.pdf",
      bytes: pdf.length,
      sha256: sha256(pdf),
      url: ARXIV_PDF,
      final_url: ARXIV_PDF,
      redirects: [],
      host: "arxiv.org",
      content_type: "application/pdf",
      verification: { pdf_header: true, eof_marker: true, content_length_match: true, provenance_written: true, published_by: expect.stringMatching(/^(link|rename)$/u) },
    });
    expect(readFileSync(out.saved!.file)).toEqual(pdf);
    expect(listing(dir)).toEqual(["2021_a-study-of-tracking_w1.pdf", "2021_a-study-of-tracking_w1.pdf.source.json"]);
    expect(await readProvenance(out.saved!.file)).toEqual({
      format: 1,
      tool: "x-literature-mcp",
      retrieved_at: new Date(clock.t).toISOString(),
      url: ARXIV_PDF,
      final_url: ARXIV_PDF,
      redirects: [],
      sha256: sha256(pdf),
      bytes: pdf.length,
      content_type: "application/pdf",
      license: "unknown",
      version: "unknown",
      declared_by: "openalex",
      title: "A study of tracking",
      year: 2021,
      ids: { doi: ["10.1000/w1"], arxiv_id: null, openalex_id: "W1" },
      note: expect.stringContaining("check the file itself"),
    });
    // what went over the wire: an honest user agent and an accept list; no cookie, key or local path
    expect(net.seen).toHaveLength(1);
    expect(net.seen[0]!.headers).toEqual({ accept: "application/pdf,*/*;q=0.8", "user-agent": USER_AGENT });
    expect(net.seen[0]!.url).toBe(ARXIV_PDF);
    expect(await pinnedAddresses(net.seen[0]!.lookup)).toEqual(["128.84.21.199"]);
    expect(clock.slept).toEqual([]);
  });

  it("upgrades a plain http copy to https and states the licence and version the source declared", async () => {
    const pdf = pdfBytes(64);
    const net = fakeNet(() => wire(200, { "content-type": "application/octet-stream" }, pdf));
    const dir = tempDir("x-lit-dl-");
    const downloader = new PdfDownloader(5000, { transport: net.transport, lookup: net.lookup, ...fakeClock() });
    const out = await downloader.save([copy("http://arxiv.org/pdf/2101.00001v1", "arxiv.org", { license: "http://creativecommons.org/licenses/by/4.0/", version: "submittedVersion", source: "crossref" })], dir, "2021_a-study-of-tracking_w1.pdf", paper);
    expect(out.state).toBe("ok");
    expect(net.seen[0]!.url).toBe("https://arxiv.org/pdf/2101.00001v1");
    expect(out.saved).toMatchObject({ url: "http://arxiv.org/pdf/2101.00001v1", final_url: "https://arxiv.org/pdf/2101.00001v1", host: "arxiv.org" });
    expect(await readProvenance(out.saved!.file)).toMatchObject({ license: "http://creativecommons.org/licenses/by/4.0/", version: "submittedVersion", declared_by: "crossref" });
    expect(out.saved!.verification.content_length_match).toBeNull();
  });

  it("follows redirects only to checked public addresses, and reports the path", async () => {
    const pdf = pdfBytes(64);
    const asked: string[] = [];
    const net = fakeNet(async (url) => {
      asked.push(url.toString());
      if (url.hostname === "repo.example") return wire(301, { location: "https://arxiv.org/pdf/2101.00001v2" }, null);
      return wire(200, { "content-type": "application/pdf", "content-length": String(pdf.length) }, pdf);
    });
    const dir = tempDir("x-lit-dl-");
    const downloader = new PdfDownloader(5000, { transport: net.transport, lookup: net.lookup, ...fakeClock() });
    const out = await downloader.save([copy("https://repo.example/handle/1234/pdf", "repo.example")], dir, "2021_a-study-of-tracking_w1.pdf", paper);
    expect(out.state).toBe("ok");
    expect(asked).toEqual(["https://repo.example/handle/1234/pdf", ARXIV_PDF]);
    expect(out.saved).toMatchObject({ url: "https://repo.example/handle/1234/pdf", final_url: ARXIV_PDF, redirects: [ARXIV_PDF] });
    // every hop was resolved on its own and pinned for its own connection
    expect(await pinnedAddresses(net.seen[0]!.lookup)).toEqual(["93.184.216.34", "2606:4700::6810:85e5"]);
    expect(await pinnedAddresses(net.seen[1]!.lookup)).toEqual(["128.84.21.199"]);
    expect(await readProvenance(out.saved!.file)).toMatchObject({ final_url: ARXIV_PDF, redirects: [ARXIV_PDF] });
  });

  it.each([
    ["loopback", "https://127.0.0.1:8443/admin.pdf"],
    ["link-local metadata service", "https://169.254.169.254/latest/meta-data/iam/security-credentials/"],
    ["cloud metadata service by address", "http://100.100.100.200/latest/meta-data/"],
    ["localhost", "http://localhost:3000/paper.pdf"],
    ["a name of the local network", "https://printer.lan/paper.pdf"],
    ["an internal name", "https://intranet.company.internal/paper.pdf"],
    ["a name that resolves to a private address", "https://rebind.example/paper.pdf"],
    ["a name with one private address among public ones", "https://mixed.example/paper.pdf"],
    ["a name that resolves to an IPv6 unique-local address", "https://v6.example/paper.pdf"],
    ["a non-https scheme", "ftp://arxiv.org/paper.pdf"],
    ["a URL with credentials", "https://user:token@arxiv.org/pdf/2101.00001v2"],
    ["a non-default port", "https://arxiv.org:8443/pdf/2101.00001v2"],
  ])("refuses %s before any connection is made", async (_label, address) => {
    const pdf = pdfBytes(64);
    const table: Record<string, string[]> = { "rebind.example": ["10.0.0.5"], "mixed.example": ["93.184.216.34", "192.168.1.1"], "v6.example": ["fd00::1"] };
    const net = fakeNet(() => wire(200, { "content-type": "application/pdf" }, pdf), table);
    const dir = tempDir("x-lit-dl-");
    const downloader = new PdfDownloader(5000, { transport: net.transport, lookup: net.lookup, ...fakeClock() });
    const out = await downloader.save([copy(address, "any")], dir, "2021_a-study-of-tracking_w1.pdf", paper);
    expect(out.state).toBe("failed");
    expect(out.attempts).toHaveLength(1);
    expect(out.attempts[0]!.status).toBe("unsafe_host");
    expect(out.attempts[0]!.message).toBeTruthy();
    // the transport was never asked to connect
    expect(net.seen).toEqual([]);
    expect(listing(dir)).toEqual([]);
    expect(out.stop_reason).toBe("no offered copy could be downloaded");
  });

  it("refuses a redirect that leads to a non-public address, and never follows it", async () => {
    const pdf = pdfBytes(64);
    const net = fakeNet((url) => (url.hostname === "repo.example" ? wire(302, { location: "https://127.0.0.1/secret.pdf" }, null) : wire(200, { "content-type": "application/pdf" }, pdf)));
    const dir = tempDir("x-lit-dl-");
    const downloader = new PdfDownloader(5000, { transport: net.transport, lookup: net.lookup, ...fakeClock() });
    const out = await downloader.save([copy("https://repo.example/paper.pdf", "repo.example")], dir, "2021_a-study-of-tracking_w1.pdf", paper);
    expect(out.state).toBe("failed");
    expect(out.attempts[0]).toMatchObject({ status: "unsafe_host", http_status: null });
    expect(out.attempts[0]!.message).toContain("IP-literal");
    expect(net.seen.map((call) => call.url)).toEqual(["https://repo.example/paper.pdf"]);
    expect(listing(dir)).toEqual([]);

    // the same for a redirect by NAME to a host that resolves inside the network
    const named = fakeNet((url) => (url.hostname === "repo.example" ? wire(302, { location: "https://rebind.example/secret.pdf" }, null) : wire(200, {}, pdf)), { ...PUBLIC, "rebind.example": ["10.1.2.3"] });
    const out2 = await new PdfDownloader(5000, { transport: named.transport, lookup: named.lookup, ...fakeClock() }).save([copy("https://repo.example/paper.pdf", "repo.example")], dir, "2021_a-study-of-tracking_w1.pdf", paper);
    expect(out2.attempts[0]).toMatchObject({ status: "unsafe_host" });
    expect(out2.attempts[0]!.message).toContain("10.1.2.3");
    expect(named.seen).toHaveLength(1);
    // a redirect to a scheme or port that is not allowed
    const port = fakeNet(() => wire(302, { location: "https://arxiv.org:8443/pdf/x.pdf" }, null));
    const out3 = await new PdfDownloader(5000, { transport: port.transport, lookup: port.lookup, ...fakeClock() }).save([copy("https://repo.example/paper.pdf", "repo.example")], dir, "2021_a-study-of-tracking_w1.pdf", paper);
    expect(out3.attempts[0]).toMatchObject({ status: "unsafe_host" });
    expect(out3.attempts[0]!.message).toContain("port 8443");
    expect(port.seen).toHaveLength(1);
  });

  it("stops after a bounded number of redirects and names a redirect without a target", async () => {
    const net = fakeNet((url) => wire(302, { location: url.hostname === "repo.example" ? "https://mirror.example/1.pdf" : "https://repo.example/1.pdf" }, null));
    const dir = tempDir("x-lit-dl-");
    const out = await new PdfDownloader(5000, { transport: net.transport, lookup: net.lookup, ...fakeClock() }).save([copy("https://repo.example/paper.pdf", "repo.example")], dir, "2021_a-study-of-tracking_w1.pdf", paper);
    expect(out.state).toBe("failed");
    expect(out.attempts[0]).toMatchObject({ status: "http_error", http_status: 302 });
    expect(out.attempts[0]!.message).toContain(`more than ${MAX_REDIRECTS} redirects`);
    expect(net.seen).toHaveLength(MAX_REDIRECTS + 1);
    expect(out.attempts[0]!.via).toHaveLength(MAX_REDIRECTS);
    const noTarget = fakeNet(() => wire(302, {}, null));
    const out2 = await new PdfDownloader(5000, { transport: noTarget.transport, lookup: noTarget.lookup, ...fakeClock() }).save([copy("https://repo.example/paper.pdf", "repo.example")], dir, "2021_a-study-of-tracking_w1.pdf", paper);
    expect(out2.attempts[0]).toMatchObject({ status: "http_error", message: expect.stringContaining("without a target") });
    expect(listing(dir)).toEqual([]);
  });

  it.each([
    [404, "not_found"],
    [410, "not_found"],
    [401, "forbidden"],
    [403, "forbidden"],
    [429, "rate_limited"],
    [500, "http_error"],
    [503, "http_error"],
    [206, "http_error"],
  ] as const)("reports HTTP %i as %s and writes nothing", async (status, expected) => {
    const net = fakeNet(() => wire(status, { "content-type": "text/html" }, Buffer.from("<html>no</html>")));
    const dir = tempDir("x-lit-dl-");
    const out = await new PdfDownloader(5000, { transport: net.transport, lookup: net.lookup, ...fakeClock() }).save([copy(ARXIV_PDF, "arxiv.org")], dir, "2021_a-study-of-tracking_w1.pdf", paper);
    expect(out.state).toBe("failed");
    expect(out.attempts[0]).toMatchObject({ status: expected, http_status: status, message: "arxiv.org answered HTTP " + status });
    expect(listing(dir)).toEqual([]);
  });

  it("reports a network failure and an unreachable host without retrying", async () => {
    const refused = Object.assign(new Error("connect ECONNREFUSED 128.84.21.199:443"), { code: "ECONNREFUSED" });
    const net = fakeNet(() => Promise.reject(refused));
    const dir = tempDir("x-lit-dl-");
    const out = await new PdfDownloader(5000, { transport: net.transport, lookup: net.lookup, ...fakeClock() }).save([copy(ARXIV_PDF, "arxiv.org")], dir, "2021_a-study-of-tracking_w1.pdf", paper);
    expect(out.attempts[0]).toMatchObject({ status: "network_error", http_status: null, message: expect.stringContaining("cannot reach the host") });
    expect(out.attempts[0]!.message).toContain("ECONNREFUSED");
    // the address of the failure is not padded with anything local
    expect(out.attempts[0]!.message).not.toContain(dir);
    expect(net.seen).toHaveLength(1);
    const unknown = fakeNet(() => wire(200, {}, pdfBytes(8)), {});
    const out2 = await new PdfDownloader(5000, { transport: unknown.transport, lookup: unknown.lookup, ...fakeClock() }).save([copy(ARXIV_PDF, "arxiv.org")], dir, "2021_a-study-of-tracking_w1.pdf", paper);
    expect(out2.attempts[0]).toMatchObject({ status: "unsafe_host", message: "cannot resolve arxiv.org: ENOTFOUND" });
    expect(unknown.seen).toEqual([]);
  });

  it("saves nothing that is not a complete PDF", async () => {
    const dir = tempDir("x-lit-dl-");
    const cases: Array<[string, Buffer, Record<string, string>, string]> = [
      ["an HTML page", Buffer.from("<html><body>Please log in.</body></html>"), { "content-type": "text/html; charset=utf-8" }, "not_a_pdf"],
      ["HTML served as PDF", Buffer.from("<!doctype html><html>captcha</html>"), { "content-type": "application/pdf" }, "not_a_pdf"],
      ["a JSON answer", Buffer.from('{"error":"quota"}'), { "content-type": "application/json" }, "not_a_pdf"],
      ["a file without the PDF header", Buffer.from("%!PS-Adobe-3.0\n%%EOF\n"), { "content-type": "application/octet-stream" }, "not_a_pdf"],
      ["a PDF that does not end with %%EOF", pdfBytes(64).subarray(0, pdfBytes(64).length - 8), { "content-type": "application/pdf" }, "truncated"],
      ["fewer bytes than announced", pdfBytes(64), { "content-type": "application/pdf", "content-length": String(pdfBytes(64).length + 500) }, "truncated"],
      ["an empty answer", Buffer.alloc(0), { "content-type": "application/pdf" }, "not_a_pdf"],
    ];
    for (const [label, body, headers, expected] of cases) {
      const net = fakeNet(() => wire(200, headers, body));
      const out = await new PdfDownloader(5000, { transport: net.transport, lookup: net.lookup, ...fakeClock() }).save([copy(ARXIV_PDF, "arxiv.org")], dir, "2021_a-study-of-tracking_w1.pdf", paper);
      expect(out.state, label).toBe("failed");
      expect(out.attempts[0]!.status, label).toBe(expected);
      expect(listing(dir), label).toEqual([]);
    }
    // the signature is found within the first kilobyte, not only at byte 0
    const leading = Buffer.concat([Buffer.from("\n".repeat(900)), pdfBytes(64)]);
    const tolerant = fakeNet(() => wire(200, { "content-type": "application/pdf" }, leading));
    const ok = await new PdfDownloader(5000, { transport: tolerant.transport, lookup: tolerant.lookup, ...fakeClock() }).save([copy(ARXIV_PDF, "arxiv.org")], dir, "2021_a-study-of-tracking_w1.pdf", paper);
    expect(ok.state).toBe("ok");
    expect(readFileSync(ok.saved!.file)).toEqual(leading);
  });

  it("keeps to the size limit, announced or not", async () => {
    const dir = tempDir("x-lit-dl-");
    const pdf = pdfBytes(4096);
    const announced = fakeNet(() => wire(200, { "content-type": "application/pdf", "content-length": String(pdf.length * 2) }, pdf));
    const env = { lookup: announced.lookup, ...fakeClock(), maxBytes: 4096 };
    const out = await new PdfDownloader(5000, { ...env, transport: announced.transport }).save([copy(ARXIV_PDF, "arxiv.org")], dir, "2021_a-study-of-tracking_w1.pdf", paper);
    expect(out.state).toBe("failed");
    expect(out.attempts[0]).toMatchObject({ status: "too_large", message: expect.stringContaining("0 MB") });
    expect(announced.seen).toHaveLength(1);
    // nothing announced: the limit is enforced on the bytes as they arrive, and the part file is removed
    function endless(): ReadableStream<Uint8Array> {
      let sent = 0;
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          const chunk = sent === 0 ? Buffer.from("%PDF-1.7\n") : Buffer.alloc(1024, 0x20);
          sent += chunk.length;
          controller.enqueue(new Uint8Array(chunk));
        },
      });
    }
    const streamed = fakeNet(() => wire(200, { "content-type": "application/pdf" }, endless()));
    const out2 = await new PdfDownloader(10_000, { ...env, transport: streamed.transport }).save([copy(ARXIV_PDF, "arxiv.org")], dir, "2021_a-study-of-tracking_w1.pdf", paper);
    expect(out2.state).toBe("failed");
    expect(out2.attempts[0]!.status).toBe("too_large");
    expect(listing(dir)).toEqual([]);
    // under the limit the same stream shape is fine
    const small = fakeNet(() => wire(200, { "content-type": "application/pdf" }, pdfBytes(1024)));
    const out3 = await new PdfDownloader(10_000, { ...env, transport: small.transport }).save([copy(ARXIV_PDF, "arxiv.org")], dir, "2021_a-study-of-tracking_w1.pdf", paper);
    expect(out3.state).toBe("ok");
  });

  it("gives up when the server stalls, in the body as well as before the name resolves", async () => {
    const dir = tempDir("x-lit-dl-");
    function stallsAfter(first: string): ReadableStream<Uint8Array> {
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(Buffer.from(first)));
          // ...and never another chunk, and no end
        },
      });
    }
    const net = fakeNet(() => wire(200, { "content-type": "application/pdf", "content-length": "100000" }, stallsAfter("%PDF-1.7\n")));
    const started = Date.now();
    const out = await new PdfDownloader(300, { transport: net.transport, lookup: net.lookup }).save([copy(ARXIV_PDF, "arxiv.org")], dir, "2021_a-study-of-tracking_w1.pdf", paper);
    expect(out.state).toBe("failed");
    expect(out.attempts[0]).toMatchObject({ status: "timeout", message: expect.stringContaining("0.3 seconds") });
    expect(Date.now() - started).toBeGreaterThanOrEqual(280);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(listing(dir)).toEqual([]);

    const hanging = fakeNet(() => wire(200, {}, pdfBytes(8)), {});
    const slowName = { transport: hanging.transport, lookup: () => new Promise<string[]>(() => undefined) };
    const out2 = await new PdfDownloader(300, slowName).save([copy(ARXIV_PDF, "arxiv.org")], dir, "2021_a-study-of-tracking_w1.pdf", paper);
    expect(out2.attempts[0]).toMatchObject({ status: "timeout", message: expect.stringContaining("the name arxiv.org") });
    expect(hanging.seen).toEqual([]);
    // no redirect answer at all
    const silent = fakeNet(() => new Promise<WireResponse>(() => undefined));
    const out3 = await new PdfDownloader(300, { transport: silent.transport, lookup: silent.lookup }).save([copy(ARXIV_PDF, "arxiv.org")], dir, "2021_a-study-of-tracking_w1.pdf", paper);
    expect(out3.attempts[0]).toMatchObject({ status: "timeout" });
    expect(listing(dir)).toEqual([]);
  });

  it("never replaces a file: the same bytes are recognised, different bytes get another name", async () => {
    const pdf = pdfBytes(300);
    const other = pdfBytes(301);
    const name = "2021_a-study-of-tracking_w1.pdf";
    const net = fakeNet(() => wire(200, { "content-type": "application/pdf", "content-length": String(pdf.length) }, pdf));
    const dir = tempDir("x-lit-dl-");
    const downloader = new PdfDownloader(5000, { transport: net.transport, lookup: net.lookup, ...fakeClock() });

    // 1. a file of that name with its provenance record and the same size: not asked for again
    writeFileSync(join(dir, name), pdf);
    writeFileSync(join(dir, `${name}.source.json`), JSON.stringify({ format: 1, tool: "x-literature-mcp", url: "https://elsewhere.example/old.pdf", sha256: sha256(pdf), bytes: pdf.length }));
    const before = statSync(join(dir, name)).mtimeMs;
    const again = await downloader.save([copy(ARXIV_PDF, "arxiv.org")], dir, name, paper);
    expect(again.state).toBe("already_saved");
    expect(again.existing).toMatchObject({ name, bytes: pdf.length, verified: true });
    expect(net.seen).toEqual([]);
    expect(statSync(join(dir, name)).mtimeMs).toBe(before);

    // 2. the same bytes without a provenance record: downloaded, recognised, and the record is added
    rmSync(join(dir, `${name}.source.json`));
    const same = await downloader.save([copy(ARXIV_PDF, "arxiv.org")], dir, name, paper);
    expect(same.state).toBe("already_saved");
    expect(same.existing).toMatchObject({ verified: true, provenance: { sha256: sha256(pdf), url: ARXIV_PDF } });
    expect(net.seen).toHaveLength(1);
    expect(statSync(join(dir, name)).mtimeMs).toBe(before);
    expect(listing(dir)).toEqual([name, `${name}.source.json`]);

    // 3. different bytes under that name: the existing file stays, the new one gets a hash suffix before ".pdf"
    rmSync(join(dir, `${name}.source.json`));
    writeFileSync(join(dir, name), other);
    const otherBefore = statSync(join(dir, name)).mtimeMs;
    const renamed = await downloader.save([copy(ARXIV_PDF, "arxiv.org")], dir, name, paper);
    const suffixed = `2021_a-study-of-tracking_w1-${sha256(pdf).slice(0, 8)}.pdf`;
    expect(renamed.state).toBe("ok");
    expect(renamed.saved!.name).toBe(suffixed);
    expect(readFileSync(join(dir, name))).toEqual(other);
    expect(statSync(join(dir, name)).mtimeMs).toBe(otherBefore);
    expect(readFileSync(renamed.saved!.file)).toEqual(pdf);
    expect(listing(dir)).toEqual([name, suffixed, `${suffixed}.source.json`].sort());

    // 4. both names taken by different files: nothing is written
    rmSync(renamed.saved!.file);
    rmSync(`${renamed.saved!.file}.source.json`);
    writeFileSync(join(dir, suffixed), pdfBytes(302));
    const conflict = await downloader.save([copy(ARXIV_PDF, "arxiv.org")], dir, name, paper);
    expect(conflict.state).toBe("failed");
    expect(conflict.attempts[0]).toMatchObject({ status: "name_conflict" });
    expect(readFileSync(join(dir, name))).toEqual(other);
    expect(readFileSync(join(dir, suffixed))).toEqual(pdfBytes(302));
    expect(listing(dir)).toHaveLength(2);
  });

  it("publishes a verified file under its final name in one step that fails if the name is taken", async () => {
    const dir = tempDir("x-lit-dl-");
    writeFileSync(join(dir, "a.part"), "new");
    writeFileSync(join(dir, "a.pdf"), "old");
    expect(await publishNew(join(dir, "a.part"), join(dir, "a.pdf"))).toEqual({ state: "exists" });
    expect(readFileSync(join(dir, "a.pdf"), "utf8")).toBe("old");
    expect(listing(dir)).toEqual(["a.pdf"]);
    writeFileSync(join(dir, "a.part"), "new");
    expect(await publishNew(join(dir, "a.part"), join(dir, "b.pdf"))).toEqual({ state: "published", by: expect.stringMatching(/^(link|rename)$/u) });
    expect(readFileSync(join(dir, "b.pdf"), "utf8")).toBe("new");
    expect(listing(dir)).toEqual(["a.pdf", "b.pdf"]);
    // a final path in a folder that does not exist
    writeFileSync(join(dir, "c.part"), "new");
    expect(await publishNew(join(dir, "c.part"), join(dir, "missing", "c.pdf"))).toEqual({ state: "failed" });
    expect(listing(dir)).toEqual(["a.pdf", "b.pdf"]);
  });

  it("refuses a file name that is not a plain name, before any request", async () => {
    const pdf = pdfBytes(8);
    const net = fakeNet(() => wire(200, {}, pdf));
    const dir = tempDir("x-lit-dl-");
    for (const name of ["../../outside.pdf", "..\\..\\outside.pdf", ".hidden.pdf", "a.b.pdf"]) {
      const out = await new PdfDownloader(5000, { transport: net.transport, lookup: net.lookup, ...fakeClock() }).save([copy(ARXIV_PDF, "arxiv.org")], dir, name, paper);
      expect(out.state, name).toBe("failed");
      expect(out.attempts, name).toEqual([]);
      expect(out.stop_reason, name).toContain("not a plain name");
    }
    expect(net.seen).toEqual([]);
    expect(listing(dir)).toEqual([]);
  });

  it("tries the declared copies in order, at most three addresses, and leaves a host alone after it refused or rate-limited", async () => {
    const pdf = pdfBytes(16);
    const dir = tempDir("x-lit-dl-");
    const seenHosts: string[] = [];
    const net = fakeNet((url) => {
      seenHosts.push(url.hostname);
      if (url.hostname === "publisher.example") return wire(403, {}, null);
      if (url.hostname === "second.example") return wire(429, { "retry-after": "3600" }, null);
      return wire(404, {}, null);
    });
    const copies = [
      copy("https://publisher.example/a.pdf", "publisher.example", { source: "crossref" }),
      copy("https://publisher.example/b.pdf", "publisher.example", { source: "crossref" }),
      copy("https://second.example/a.pdf", "second.example"),
      copy("https://second.example/b.pdf", "second.example"),
      copy("https://arxiv.org/pdf/2101.00001v2", "arxiv.org"),
      copy("https://mirror.example/a.pdf", "mirror.example"),
    ];
    const out = await new PdfDownloader(5000, { transport: net.transport, lookup: net.lookup, ...fakeClock() }).save(copies, dir, "2021_a-study-of-tracking_w1.pdf", paper);
    expect(out.state).toBe("failed");
    expect(out.attempts.map((a) => [a.host, a.status, a.http_status])).toEqual([
      ["publisher.example", "forbidden", 403],
      ["second.example", "rate_limited", 429],
      ["arxiv.org", "not_found", 404],
    ]);
    expect(seenHosts).toEqual(["publisher.example", "second.example", "arxiv.org"]);
    expect(MAX_ATTEMPTS).toBe(3);
    expect(out.stop_reason).toBe("no offered copy could be downloaded");
    // the next address is used when one is simply not there
    const then = fakeNet((url) => (url.hostname === "publisher.example" ? wire(404, {}, null) : wire(200, { "content-type": "application/pdf" }, pdf)));
    const out2 = await new PdfDownloader(5000, { transport: then.transport, lookup: then.lookup, ...fakeClock() }).save(copies, dir, "2021_a-study-of-tracking_w1.pdf", paper);
    expect(out2.state).toBe("ok");
    // a 404 on one address does not condemn the host: the next address of the same host is asked too
    expect(out2.attempts.map((a) => [a.host, a.status])).toEqual([
      ["publisher.example", "not_found"],
      ["publisher.example", "not_found"],
      ["second.example", "ok"],
    ]);
    expect(out2.saved!.url).toBe("https://second.example/a.pdf");
    expect(listing(dir)).toEqual(["2021_a-study-of-tracking_w1.pdf", "2021_a-study-of-tracking_w1.pdf.source.json"]);
  });

  it("does not mistake an HTML landing page for a PDF", async () => {
    const dir = tempDir("x-lit-dl-");
    const pdf = pdfBytes(16);
    const net = fakeNet((url) => (url.pathname.startsWith("/abs/") ? wire(200, { "content-type": "text/html; charset=utf-8" }, Buffer.from("<html>abstract page</html>")) : wire(200, { "content-type": "application/pdf" }, pdf)));
    const out = await new PdfDownloader(5000, { transport: net.transport, lookup: net.lookup, ...fakeClock() }).save([copy("https://arxiv.org/abs/2101.00001", "arxiv.org"), copy(ARXIV_PDF, "arxiv.org")], dir, "2021_a-study-of-tracking_w1.pdf", paper);
    // the page is recognised by its content type; the same host is then left alone
    expect(out.state).toBe("failed");
    expect(out.attempts).toHaveLength(1);
    expect(out.attempts[0]).toMatchObject({ status: "not_a_pdf", http_status: 200, message: expect.stringContaining("browser session") });
    expect(listing(dir)).toEqual([]);
  });

  it("downloads one at a time, at least three seconds apart", async () => {
    const pdf = pdfBytes(16);
    const order: string[] = [];
    const net = fakeNet(async (url) => {
      order.push(`start ${url.pathname}`);
      await new Promise((resolve) => setImmediate(resolve));
      order.push(`end ${url.pathname}`);
      return wire(200, { "content-type": "application/pdf" }, pdf);
    });
    const dir = tempDir("x-lit-dl-");
    const clock = fakeClock();
    const downloader = new PdfDownloader(5000, { transport: net.transport, lookup: net.lookup, now: clock.now, sleep: clock.sleep });
    const [first, second] = await Promise.all([
      downloader.save([copy("https://arxiv.org/pdf/2101.00001v2", "arxiv.org")], dir, "one.pdf", { ...paper, title: "One" }),
      downloader.save([copy("https://mirror.example/two.pdf", "mirror.example")], dir, "two.pdf", { ...paper, title: "Two" }),
    ]);
    expect(first.state).toBe("ok");
    expect(second.state).toBe("ok");
    expect(order).toEqual(["start /pdf/2101.00001v2", "end /pdf/2101.00001v2", "start /two.pdf", "end /two.pdf"]);
    expect(clock.slept).toEqual([MIN_DOWNLOAD_INTERVAL_MS]);
    expect(listing(dir)).toEqual(["one.pdf", "one.pdf.source.json", "two.pdf", "two.pdf.source.json"]);
  });
});

// ------------------------------------------------------------------ the real request code, on loopback

describe("the request code", () => {
  let server: Server;
  let port = 0;
  const received: Array<{ url?: string; headers: IncomingHttpHeaders; addresses: string[] }> = [];
  const pdf = pdfBytes(256);

  beforeAll(async () => {
    server = createServer((req, res) => {
      received.push({ url: req.url, headers: req.headers, addresses: [] });
      if (req.url === "/slow.pdf") {
        res.writeHead(200, { "content-type": "application/pdf", "content-length": String(pdf.length) });
        res.write(pdf.subarray(0, 100));
        return; // stalls
      }
      res.writeHead(200, { "content-type": "application/pdf", "content-length": String(pdf.length) });
      res.end(pdf);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("connects only through the addresses it was given (a name that does not resolve still reaches the pinned one)", async () => {
    const transport = httpsTransport(httpRequest);
    const response = await transport(`http://name-that-does-not-resolve.invalid:${port}/paper.pdf`, { accept: "application/pdf", "user-agent": "x-literature-mcp-test" }, pinnedLookup(["127.0.0.1"]), AbortSignal.timeout(8000));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(response.headers.get("content-length")).toBe(String(pdf.length));
    expect(Buffer.from(await new Response(response.body!).arrayBuffer())).toEqual(pdf);
    const seen = received.at(-1)!;
    expect(seen.url).toBe("/paper.pdf");
    expect(seen.headers["user-agent"]).toBe("x-literature-mcp-test");
    expect(seen.headers.accept).toBe("application/pdf");
    for (const header of ["cookie", "authorization", "proxy-authorization", "referer"]) expect(seen.headers[header], header).toBeUndefined();
  });

  it("does not connect when the only address it was given is not the one listening (connection refused is reported, not routed around)", async () => {
    const transport = httpsTransport(httpRequest);
    // 127.0.0.2 is loopback too, but nothing listens there: the socket must use the pinned address
    await expect(transport(`http://name.invalid:${port}/paper.pdf`, {}, pinnedLookup(["127.0.0.2"]), AbortSignal.timeout(8000))).rejects.toMatchObject({ code: "ECONNREFUSED" });
  });

  it("ends a stalled answer when the signal says so, body included", async () => {
    const transport = httpsTransport(httpRequest);
    const response = await transport(`http://name.invalid:${port}/slow.pdf`, {}, pinnedLookup(["127.0.0.1"]), AbortSignal.timeout(400));
    expect(response.status).toBe(200);
    const started = Date.now();
    await expect(new Response(response.body!).arrayBuffer()).rejects.toThrow();
    // cut off by the deadline, not by the server: long before the vitest timeout
    expect(Date.now() - started).toBeLessThan(3000);
    // a signal that is already over: no request at all
    const controller = new AbortController();
    controller.abort();
    const before = received.length;
    await expect(transport(`http://name.invalid:${port}/paper.pdf`, {}, pinnedLookup(["127.0.0.1"]), controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(received).toHaveLength(before);
  });

  it("the downloader itself does not use a plain-http port, even when the resolver hands in an address that would answer", async () => {
    const dir = tempDir("x-lit-dl-");
    const before = received.length;
    const net = { transport: httpsTransport(httpRequest), lookup: async (): Promise<string[]> => ["127.0.0.1"] };
    const out = await new PdfDownloader(8000, { ...net, ...fakeClock() }).save([{ url: null, pdf_url: `http://loopback.example:${port}/paper.pdf`, license: null, version: null, host: "loopback.example", source: "arxiv" }], dir, "2021_a-study-of-tracking_w1.pdf", paper);
    // refused before anything is sent: only https on the default port is ever requested
    expect(out.state).toBe("failed");
    expect(out.attempts[0]).toMatchObject({ status: "unsafe_host", message: expect.stringContaining("port") });
    expect(listing(dir)).toEqual([]);
    expect(received).toHaveLength(before);
  });
});

// ------------------------------------------------------------------ the download operation

describe("the download operation (metadata, then transfer)", () => {
  type Config = ReturnType<typeof parseDiscoveryConfig>["config"];

  interface SetupOptions {
    /** fields of the OpenAlex work that answer the lookup */
    work?: Record<string, unknown>;
    /** the transfer: what the declared copy's host answers */
    respond?: Respond;
    ingest?: Ingest | null;
    cacheDir?: string | null;
    /** the metadata sources answer HTTP 503 */
    metadataDown?: boolean;
    /** where files are saved (default: a folder below the test's own temp folder) */
    downloadDir?: string;
    /** the limit of one metadata request (default: the 20 seconds of the settings) */
    timeoutMs?: number;
  }

  function setup(extra: SetupOptions = {}): { d: ReturnType<typeof createDiscovery>; dir: string; net: ReturnType<typeof fakeNet>; metadata: string[] } {
    const root = tempDir("x-lit-op-");
    const dir = extra.downloadDir ?? join(root, "downloads");
    const metadata: string[] = [];
    const httpEnv: HttpEnv = {
      sleep: async () => undefined,
      fetchImpl: (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        metadata.push(url);
        if (extra.metadataDown === true) return new Response("upstream unavailable", { status: 503 });
        const decoded = decodeURIComponent(url);
        if (decoded.includes("/works/doi:10.1000/w1")) {
          return new Response(JSON.stringify(workFixture("W1", "A study of tracking", extra.work ?? {})), { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response("Resource not found.", { status: 404 });
      }) as typeof fetch,
    };
    const pdf = pdfBytes(128);
    const net = fakeNet(extra.respond ?? (() => wire(200, { "content-type": "application/pdf", "content-length": String(pdf.length) }, pdf)));
    const clock = fakeClock();
    const { config } = parseDiscoveryConfig({}, "C:/cache");
    const cfg: Config = { ...config, network: ["openalex", "crossref", "arxiv"], downloadDir: dir, cacheDir: extra.cacheDir ?? null, ...(extra.timeoutMs !== undefined ? { timeoutMs: extra.timeoutMs } : {}) };
    const deps: DiscoveryDeps = {
      cfg,
      httpEnv,
      downloadEnv: { transport: net.transport, lookup: net.lookup, now: clock.now, sleep: clock.sleep },
      // no cache folder given: the response cache is off; given: the discovery builds it there
      ...(extra.cacheDir === undefined ? { cache: null } : {}),
      now: () => new Date(clock.t),
      ingest: extra.ingest ?? null,
    };
    return { d: createDiscovery(deps), dir, net, metadata };
  }

  const OA_LOCATION = { landing_page_url: "https://arxiv.org/abs/2101.00001", pdf_url: ARXIV_PDF, license: null, version: "submittedVersion", is_oa: true };

  function workFixture(id: string, title: string, extra: Record<string, unknown>): Record<string, unknown> {
    return {
      id: `https://openalex.org/${id}`,
      doi: "https://doi.org/10.1000/w1",
      title,
      publication_year: 2021,
      publication_date: "2021-06-01",
      type: "article",
      authorships: [{ raw_author_name: "Ada Lovelace", author: { display_name: "Ada Lovelace", given: "Ada", family: "Lovelace" } }],
      primary_location: { landing_page_url: "https://doi.org/10.1000/w1", source: { display_name: "Journal of Tests" } },
      best_oa_location: OA_LOCATION,
      open_access: { is_oa: true, oa_status: "green" },
      locations: [{ ...OA_LOCATION, doi: "https://doi.org/10.48550/arxiv.2101.00001" }],
      ids: { openalex: `https://openalex.org/${id}`, arxiv: "https://arxiv.org/abs/2101.00001" },
      ...extra,
    };
  }

  /** what the clock of a call was set to, in milliseconds: the deadlines the code registered with setTimeout */
  async function deadlinesOf(run: () => Promise<unknown>): Promise<number[]> {
    const delays: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: (...args: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
      delays.push(ms ?? 0);
      return realSetTimeout(fn, ms, ...rest);
    }) as unknown as typeof setTimeout);
    try {
      await run();
    } finally {
      spy.mockRestore();
    }
    return delays;
  }

  it("gives a download attempt its own limit of 120 seconds, not the 20 seconds of a metadata request", async () => {
    // found in a real client session: a larger PDF arrived only in part within the limit of a metadata request
    const first = setup();
    expect(await deadlinesOf(() => first.d.download({ id: "10.1000/w1" }))).toEqual([120_000]);
    // a metadata limit set higher than that is kept for downloads too
    const longer = setup({ timeoutMs: 150_000 });
    expect(await deadlinesOf(() => longer.d.download({ id: "10.1000/w1" }))).toEqual([150_000]);
    // a metadata request itself keeps the limit of the settings
    const short = setup({ timeoutMs: 5_000 });
    expect(await deadlinesOf(() => short.d.download({ id: "10.1000/w1" }))).toEqual([120_000]);
  });

  it("looks the paper up, saves the declared open-access copy and reports exactly how far the full text got", async () => {
    const { d, dir, metadata } = setup();
    const out = await d.download({ id: "10.1000/w1" });
    expect(out.status).toBe("ok");
    expect(out.paper).toMatchObject({ title: "A study of tracking", year: 2021, doi: "10.1000/w1", arxiv_id: "2101.00001" });
    expect(out.open_access).toMatchObject({ declared: true, oa_status: "green", copies: [{ host: "arxiv.org", pdf_url: ARXIV_PDF, license: "unknown", version: "submittedVersion", declared_by: "openalex", direct_pdf: true }], tried: ["arxiv.org"] });
    const download = out.download as Record<string, unknown>;
    expect(download.state).toBe("ok");
    expect(download.directory).toBe(dir);
    expect(download.file_name).toBe("2021_a-study-of-tracking_w1.pdf");
    expect(download.attempts).toEqual([{ url: ARXIV_PDF, host: "arxiv.org", status: "ok", http_status: 200 }]);
    const saved = download.saved as Record<string, unknown>;
    expect(saved).toMatchObject({ name: "2021_a-study-of-tracking_w1.pdf", url: ARXIV_PDF, final_url: ARXIV_PDF, host: "arxiv.org", license: "unknown", version: "submittedVersion", declared_by: "openalex", verification: { pdf_header: true, eof_marker: true, content_length_match: true, provenance_written: true } });
    const file = saved.path as string;
    expect(readFileSync(file).subarray(0, 9).toString("latin1")).toBe("%PDF-1.7\n");
    expect(saved.sha256).toBe(sha256(readFileSync(file)));
    expect(readFileSync(`${file}.source.json`, "utf8")).toContain(ARXIV_PDF);
    expect(saved.provenance_file).toBe(`${file}.source.json`);
    // outside the PDF folder: on disk and verified, but not part of the local library
    expect(out.full_text).toEqual({ state: "verified_pdf" });
    expect(out.library).toMatchObject({ indexed: false, paper_id: null, message: expect.stringContaining("refresh_index") });
    expect(out.more).toEqual(expect.stringContaining("refresh_index"));
    expect(listing(dir)).toEqual(["2021_a-study-of-tracking_w1.pdf", "2021_a-study-of-tracking_w1.pdf.source.json"]);
    expect(metadata.some((url) => url.includes("api.openalex.org"))).toBe(true);
    // only the identifier was sent, and only to the two metadata hosts
    expect([...new Set(metadata.map((url) => new URL(url).origin))].sort()).toEqual(["https://api.crossref.org", "https://api.openalex.org"]);
    expect(decodeURIComponent(metadata[0]!)).toContain("/works/doi:10.1000/w1");
    expect((out.notes as string[]).join(" ")).toContain("not the right to redistribute");
  });

  it("says indexed when the library took the file", async () => {
    const ingest: Ingest = async () => ({ indexed: true, paper_id: "p0123456789abcdef", rel_paths: ["sub/2021_x.pdf"], index_status: "ok", page_count: 12 });
    const { d } = setup({ ingest });
    const out = await d.download({ id: "10.1000/w1" });
    expect(out.full_text).toEqual({ state: "indexed" });
    expect(out.library).toMatchObject({ indexed: true, paper_id: "p0123456789abcdef", index_status: "ok", page_count: 12 });
    expect(out.more).toEqual(expect.stringContaining("get_paper_structure"));
  });

  it.each([
    ["a loopback address", "https://127.0.0.1:8443/internal/secret.pdf"],
    ["the cloud metadata service", "https://169.254.169.254/latest/meta-data/iam/security-credentials/"],
    ["a name of the local network", "https://intranet.company.internal/internal/secret.pdf"],
    ["a name that resolves to a private address", "https://rebind.example/internal/secret.pdf"],
  ])("refuses, as an open-access copy, %s that a source declares", async (_label, pdf_url) => {
    const { d, dir, net } = setup({ work: { best_oa_location: { ...OA_LOCATION, pdf_url }, locations: [] } });
    const out = await d.download({ id: "10.1000/w1" });
    expect(out.status).toBe("failed");
    // the declared copy is shown as declared (nothing is hidden from the caller) …
    expect((out.open_access as Record<string, unknown>).copies).toEqual([expect.objectContaining({ pdf_url, declared_by: "openalex", direct_pdf: true })]);
    // … and refused: no connection, no file, and the reason stated
    expect((out.download as Record<string, unknown>).attempts).toEqual([expect.objectContaining({ status: "unsafe_host", url: pdf_url })]);
    expect(((out.download as Record<string, unknown>).attempts as Array<{ message?: string }>)[0]!.message).toBeTruthy();
    expect(out.full_text).toEqual({ state: "oa_url_discovered", reason: "no declared copy could be downloaded; see download.attempts" });
    expect(net.seen).toEqual([]);
    // nothing was written, not even the download folder
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(join(dir, ".."))).toBe(true);
  });

  it("tells the states before a file apart: no open-access copy, no direct address, nothing found, feature off", async () => {
    const closed = setup({ work: { open_access: { is_oa: false, oa_status: "closed" }, best_oa_location: null, locations: [] } });
    expect(await closed.d.download({ id: "10.1000/w1" })).toMatchObject({ status: "no_open_access", download: null, library: null, full_text: { state: "metadata_only", reason: "no enabled source declares an open-access copy" }, more: expect.stringContaining("subscription") });

    const landing = setup({ work: { best_oa_location: { ...OA_LOCATION, pdf_url: null }, locations: [{ ...OA_LOCATION, pdf_url: null }] } });
    expect(await landing.d.download({ id: "10.1000/w1" })).toMatchObject({ status: "no_direct_pdf", full_text: { state: "oa_url_discovered", reason: "the declared copies have no direct PDF address" } });
    expect(landing.net.seen).toEqual([]);

    const missing = setup();
    const notFound = await missing.d.download({ id: "10.9999/unknown" });
    expect(notFound).toMatchObject({ status: "not_found", paper: null, full_text: { state: "metadata_only", reason: "no enabled source knows this identifier" } });

    const off = setup();
    expect(await off.d.download({ id: "not an id" })).toMatchObject({ status: "failed", error: "invalid_arguments" });

    const noDir = createDiscovery({ cfg: { ...(parseDiscoveryConfig({}, "C:/cache").config), network: ["openalex"] }, cache: null });
    expect(await noDir.download({ id: "10.1000/w1" })).toEqual({ status: "failed", error: "disabled", message: expect.stringContaining("X_LIT_OA_DOWNLOAD_DIR"), sources: [] });
  });

  it("does not pass a failed lookup off as 'no open-access copy'", async () => {
    const { d, dir } = setup({ metadataDown: true });
    const out = await d.download({ id: "10.1000/w1" });
    expect(out).toMatchObject({
      status: "failed",
      paper: null,
      open_access: null,
      download: null,
      full_text: { state: "metadata_only", reason: "no source could answer; see sources[].status" },
    });
    expect((out.sources as Array<Record<string, unknown>>).map((s) => [s.source, s.status, s.http_status])).toEqual([
      ["openalex", "http_error", 503],
      ["crossref", "http_error", 503],
    ]);
    // the download folder is not even created when nothing can be downloaded
    expect(existsSync(dir)).toBe(false);
  });

  it("reports a failed transfer as it is, lists what was tried, and logs what was taken from where", async () => {
    const root = tempDir("x-lit-op-");
    const cacheDir = join(root, "cache", "discovery");
    const { d, dir } = setup({ respond: () => wire(403, {}, null), cacheDir });
    const out = await d.download({ id: "10.1000/w1" });
    expect(out.status).toBe("failed");
    expect(out.download).toMatchObject({ directory: dir, state: "failed", attempts: [{ host: "arxiv.org", status: "forbidden", http_status: 403, message: "arxiv.org answered HTTP 403" }], saved: null, stop_reason: "no offered copy could be downloaded" });
    expect(out.full_text).toEqual({ state: "oa_url_discovered", reason: "no declared copy could be downloaded; see download.attempts" });
    expect(out.more).toEqual(expect.stringContaining("nothing is taken from a site that refuses"));
    expect(existsSync(dir)).toBe(false);
    // nothing was downloaded, so nothing is logged …
    expect(readdirSync(join(root, "cache"))).toEqual(["discovery"]);
  });

  it("reports a local disk problem as such (write_failed), not as a network failure, and leaves nothing behind", async () => {
    const root = tempDir("x-lit-op-");
    const blocked = join(root, "downloads");
    writeFileSync(blocked, "this path is a file, not the download folder");
    const { d, net } = setup({ downloadDir: blocked, respond: () => wire(200, { "content-type": "application/pdf", "content-length": String(pdfBytes(128).length) }, pdfBytes(128)) });
    const out = await d.download({ id: "10.1000/w1" });
    expect(out.status).toBe("failed");
    expect(out.download).toMatchObject({
      directory: blocked,
      state: "failed",
      attempts: [{ url: ARXIV_PDF, host: "arxiv.org", status: "write_failed", http_status: 200, message: expect.stringContaining("could not be written into the download folder") }],
      saved: null,
      stop_reason: "no offered copy could be downloaded",
    });
    expect(out.full_text).toEqual({ state: "oa_url_discovered", reason: "no declared copy could be downloaded; see download.attempts" });
    // the copy itself was fetched without trouble (one request, HTTP 200); only the saving failed
    expect(net.seen).toHaveLength(1);
    expect(readdirSync(root)).toEqual(["downloads"]);
    expect(readFileSync(blocked, "utf8")).toBe("this path is a file, not the download folder");
  });

  it("logs every successful download with its origin and hash (the cache folder only)", async () => {
    const root = tempDir("x-lit-op-");
    const cacheDir = join(root, "cache", "discovery");
    const { d } = setup({ cacheDir });
    const out = await d.download({ id: "10.1000/w1" });
    expect(out.status).toBe("ok");
    const lines = readFileSync(join(cacheDir, "downloads.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ title: "A study of tracking", url: ARXIV_PDF, final_url: ARXIV_PDF, host: "arxiv.org", license: null, version: "submittedVersion", declared_by: "openalex", dois: ["10.1000/w1", "10.48550/arxiv.2101.00001"] });
    expect(lines[0]!.sha256).toBe(((out.download as Record<string, unknown>).saved as Record<string, unknown>).sha256);
    expect(typeof lines[0]!.file).toBe("string");
  });
});
