/**
 * Version consistency: the server announces the package version, the cache format is
 * keyed by the extractor version, and the worker is the one the server expects.
 */

import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { EXTRACT_VERSION, WORKER_VERSION } from "../src/library.js";

const ROOT = resolve(import.meta.dirname, "..");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string; name: string; engines: { node: string } };
const serverSource = readFileSync(join(ROOT, "src", "server.ts"), "utf8");
const workerSource = readFileSync(join(ROOT, "python", "pdf_worker.py"), "utf8");
const lock = JSON.parse(readFileSync(join(ROOT, "package-lock.json"), "utf8")) as { version?: string; packages: Record<string, { version: string }> };

describe("versions", () => {
  it("package.json, the announced server version and the lock file agree", () => {
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(serverSource).toContain(`export const SERVER_VERSION = "${pkg.version}"`);
    expect(lock.packages[""]?.version).toBe(pkg.version);
    expect(lock.version ?? pkg.version).toBe(pkg.version);
    expect(pkg.name).toBe("x-literature-mcp");
  });

  it("the worker and the server agree on the worker version, which keys the cache format", () => {
    expect(workerSource).toContain(`WORKER_VERSION = "${WORKER_VERSION}"`);
    expect(EXTRACT_VERSION).toBe(`x1-${WORKER_VERSION}-${"r5.pt-v4n3"}`);
  });
});
