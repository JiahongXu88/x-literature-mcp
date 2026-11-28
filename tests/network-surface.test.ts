/**
 * Where the server can reach the network, stated once and checked against its source: only the two
 * modules that exist for the optional feature may import a network module or call `fetch`. Nothing
 * else — the library, the seven local tools, the search, the reference extraction, the caches — has a
 * way to open a connection, and none of them depends on the optional feature's code.
 *
 * This is the static half of "the local tools never use the network"; the other half is a run of the
 * server under a guard that records every connection attempt (optional.e2e.test.ts).
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..");
const POSIX = (path: string) => path.replace(/\\/gu, "/");

function sources(dir: string, suffix: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const child = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sources(child, suffix));
    else if (entry.name.endsWith(suffix)) out.push(POSIX(child.slice(ROOT.length + 1)));
  }
  return out.sort();
}

const SRC = sources(join(ROOT, "src"), ".ts");

/** the only modules allowed to import a network module or to call fetch */
const MAY_REACH_THE_NETWORK = new Set(["src/discovery/http.ts", "src/discovery/download.ts"]);

const NETWORK_MODULE = /["'](?:node:)?(?:https?|net|tls|dns(?:\/promises)?|dgram|undici)["']/u;
const NETWORK_CALL = /(?:^|[^\w.])(?:fetch|WebSocket|EventSource)\s*\(/u;
/** `fetch` used as a value ("?? fetch;", "const f = fetch") — not the word inside a sentence */
const FETCH_VALUE = /(?:\?\?|[=:]|[(,])\s*(?:globalThis\.)?fetch\s*(?:[)},;]|$)/u;
const OPTIONAL_IMPORT = /(?:from\s+|import\s*\(\s*)["']\.{1,2}\/(?:discovery\/|optional\.js)/u;

const text = (file: string) => readFileSync(join(ROOT, file), "utf8");

describe("the network surface of the server", () => {
  it("covers the whole source tree", () => {
    expect(SRC.length).toBeGreaterThan(20);
    expect(SRC).toEqual(expect.arrayContaining(["src/server.ts", "src/library.ts", "src/tools.ts", "src/optional.ts", ...MAY_REACH_THE_NETWORK]));
  });

  it("only the metadata gateway and the PDF downloader import a network module or call fetch", () => {
    const reaching = SRC.filter((file) => {
      const body = text(file);
      return NETWORK_MODULE.test(body) || NETWORK_CALL.test(body) || FETCH_VALUE.test(body);
    });
    expect(reaching).toEqual(["src/discovery/download.ts", "src/discovery/http.ts"]);
  });

  it("the library and the local tools do not depend on the optional feature", () => {
    const local = SRC.filter((file) => !file.startsWith("src/discovery/") && file !== "src/optional.ts" && file !== "src/server.ts");
    expect(local.length).toBeGreaterThan(10);
    for (const file of local) expect(OPTIONAL_IMPORT.test(text(file)), `${file} imports the optional feature`).toBe(false);
    // the server is the one place that wires the optional tools in
    expect(text("src/server.ts")).toMatch(OPTIONAL_IMPORT);
  });

  it("the gateway sends requests only to the address it is given, without following redirects itself", () => {
    const gateway = text("src/discovery/http.ts");
    expect(gateway).not.toMatch(/redirect:\s*"follow"/u);
    expect((gateway.match(/redirect:\s*"manual"/gu) ?? []).length).toBe(2);
  });

  it("the Python worker imports no network module and starts no other program", () => {
    const workers = sources(join(ROOT, "python"), ".py");
    expect(workers).toContain("python/pdf_worker.py");
    const forbidden = /^\s*(?:import|from)\s+(?:socket|ssl|http|urllib|requests|httpx|aiohttp|ftplib|smtplib|telnetlib|xmlrpc|websocket|websockets|paramiko|subprocess|multiprocessing)\b/mu;
    for (const file of workers) expect(forbidden.test(text(file)), `${file} imports a network or process module`).toBe(false);
  });
});
