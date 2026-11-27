/**
 * Cache storage primitives: write-once publication under concurrency, reconciliation
 * of racing writers, corrupt-file replacement, failure cleanup and stale temp sweeping.
 */

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { publishImmutable, publishMemo, readJsonFile, sweepStaleTmp } from "../src/store.js";

let dir: string;

function fresh(): string {
  dir = mkdtempSync(join(tmpdir(), "x-lit-store-"));
  const base = join(dir, "papers");
  mkdirSync(base);
  return base;
}

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("publishImmutable", () => {
  it("writes once, then reports an identical file as present and never rewrites it", async () => {
    const path = join(fresh(), "a.json");
    expect(await publishImmutable(path, "one")).toBe("published");
    const before = readFileSync(path, "utf8");
    expect(await publishImmutable(path, "one")).toBe("present");
    expect(await publishImmutable(path, "two")).toBe("present"); // immutable: first writer wins
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(await publishImmutable(path, "two", { replace: true })).toBe("replaced");
    expect(readFileSync(path, "utf8")).toBe("two");
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("32 concurrent writers of the same key leave exactly one valid file and no temp file", async () => {
    const path = join(fresh(), "same.json");
    const content = JSON.stringify({ payload: "x".repeat(50_000) });
    // cold: every writer starts before the file exists, so they race on the rename
    const outcomes = await Promise.all(Array.from({ length: 32 }, () => publishImmutable(path, content)));
    expect(outcomes.every((o) => o === "published" || o === "present")).toBe(true);
    expect(outcomes.some((o) => o === "published")).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(content);
    expect(readdirSync(join(dir, "papers"))).toEqual(["same.json"]);
    // warm: nobody rewrites a published file, and the outcome says so
    const before = statSync(path).mtimeMs;
    const again = await Promise.all(Array.from({ length: 32 }, () => publishImmutable(path, content)));
    expect(again.every((o) => o === "present")).toBe(true);
    expect(statSync(path).mtimeMs).toBe(before);
    expect(readdirSync(join(dir, "papers"))).toEqual(["same.json"]);
    // a different content for a published key is refused (immutable) unless `replace` is set
    expect(await publishImmutable(path, "other")).toBe("present");
    expect(readFileSync(path, "utf8")).toBe(content);
  });

  it("many keys published in parallel all arrive intact", async () => {
    const base = fresh();
    const keys = Array.from({ length: 64 }, (_, i) => `k${i}.json`);
    await Promise.all(keys.map((k, i) => publishImmutable(join(base, k), JSON.stringify({ i, pad: "p".repeat(2000) }))));
    expect(readdirSync(base).sort()).toEqual([...keys].sort());
    for (const [i, k] of keys.entries()) expect(await readJsonFile(join(base, k))).toEqual({ status: "ok", value: { i, pad: "p".repeat(2000) } });
  });

  it("replaces a corrupt file of the same key and removes its temp file on failure", async () => {
    const path = join(fresh(), "c.json");
    writeFileSync(path, "{not json");
    expect(await publishImmutable(path, "{}", { replace: true })).toBe("replaced");
    expect(readFileSync(path, "utf8")).toBe("{}");
    // an unpublishable destination (a directory in place of the file) fails without leaving debris
    const blocked = join(fresh(), "dir.json");
    const nested = join(blocked, "nested");
    await publishImmutable(join(nested, "x.json"), "1"); // creates dir.json as a directory
    await expect(publishImmutable(blocked, "1", { replace: true })).rejects.toThrow();
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
});

describe("publishMemo", () => {
  it("writes when the content changed, stays quiet when it did not, never throws", async () => {
    const path = join(fresh(), "m.json");
    expect(await publishMemo(path, "a")).toBe("written");
    expect(await publishMemo(path, "a")).toBe("unchanged");
    expect(await publishMemo(path, "b")).toBe("written");
    expect(readFileSync(path, "utf8")).toBe("b");
    writeFileSync(path, "{broken");
    expect(await publishMemo(path, "b")).toBe("written"); // a corrupt memo is simply replaced
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
});

describe("readJsonFile", () => {
  it("distinguishes absent, corrupt and ok", async () => {
    const path = join(fresh(), "r.json");
    expect(await readJsonFile(path)).toEqual({ status: "absent" });
    writeFileSync(path, "nope");
    expect((await readJsonFile(path)).status).toBe("corrupt");
    writeFileSync(path, '{"a":1}');
    expect(await readJsonFile(path)).toEqual({ status: "ok", value: { a: 1 } });
  });
});

describe("sweepStaleTmp", () => {
  it("removes only old temp files directly inside the given folders", async () => {
    const base = fresh();
    const old = Date.now() - 2 * 3_600_000;
    writeFileSync(join(base, "a.json.abc123.tmp"), "x");
    utimesSync(join(base, "a.json.abc123.tmp"), old / 1000, old / 1000);
    writeFileSync(join(base, "manifest.json.1234.1700000000000.tmp"), "x"); // legacy naming, old
    utimesSync(join(base, "manifest.json.1234.1700000000000.tmp"), old / 1000, old / 1000);
    writeFileSync(join(base, "fresh.tmp"), "x"); // another process may be writing this right now
    writeFileSync(join(base, "keep.json"), "x");
    const result = await sweepStaleTmp([base, join(dir, "missing")], 3_600_000);
    expect(result).toEqual({ removed: 2, failed: 0 });
    expect(readdirSync(base).sort()).toEqual(["fresh.tmp", "keep.json"]);
  });
});
