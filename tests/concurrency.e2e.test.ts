/**
 * Concurrency against the real server on Windows / Linux: many calls in one process,
 * several server processes on one cache directory, a process killed mid-flight,
 * corrupted cache files, an unwritable cache, and a rescan that fails while the
 * previous index stays in service. Synthetic PDFs only; everything in temp folders.
 */

import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { EXTRACT_VERSION, validateExtraction, type Extraction } from "../src/library.js";
import { FIXTURES, PYTHON, Wire, expectError, expectOk, filesBelow, fingerprint, makeWork, readWhole, removeWork, sha256, textOf, type CallRecord, type Work } from "./helpers/wire.js";

const GOLD = "extended/gold tracking paper.pdf";
const ZH = "中文 样例 论文.pdf";

/** content hashes straight from the fixture bytes: fixture path -> full SHA-256 */
function shasFromDisk(pdfRoot: string, paths: string[]): Map<string, string> {
  return new Map(paths.map((rel) => [rel, sha256(readFileSync(join(pdfRoot, ...rel.split("/"))))]));
}

/** paper ids straight from the fixture bytes (p + first 16 hex of the SHA-256) */
function idsFromDisk(pdfRoot: string, paths: string[]): Map<string, string> {
  return new Map([...shasFromDisk(pdfRoot, paths)].map(([rel, sha]) => [rel, `p${sha.slice(0, 16)}`]));
}

const ALL_FIXTURES = [ZH, GOLD, "english paper.pdf", "blank.pdf", "extended/overlong page.pdf", "extended/scanned page paper.pdf", "extended/twelve pages paper.pdf", "extended/truncated.pdf", "extended/two column paper.pdf"];

/** 32 mixed calls; `ids` maps fixture path -> paper_id */
function mixedCalls(ids: Map<string, string>, paperIdsFilter?: string[]): Array<[string, Record<string, unknown>]> {
  const id = (path: string) => {
    const found = ids.get(path);
    if (found === undefined) throw new Error(`unknown fixture ${path}`);
    return found;
  };
  const calls: Array<[string, Record<string, unknown>]> = [];
  for (let i = 0; i < 4; i += 1) calls.push(["list_papers", i % 2 === 0 ? {} : { query: "synthetic" }]);
  calls.push(
    ["search_papers", { query: "occlusion" }],
    ["search_papers", { query: "identity switch" }],
    ["search_papers", { query: "adverse kalman", mode: "doc_and" }],
    ["search_papers", { query: "遮挡" }],
    ["search_papers", { query: "track reactivation", mode: "phrase" }],
    ["search_papers", { query: "Kalman", mode: "or" }],
    ["read_paper_pages", { paper_id: id(ZH), start_page: 1, end_page: 4 }],
    ["read_paper_pages", { paper_id: id(GOLD), section: "Method" }],
    ["read_paper_pages", { paper_id: id("extended/overlong page.pdf"), start_page: 1 }],
    ["read_paper_pages", { paper_id: id("english paper.pdf"), start_page: 1, end_page: 2 }],
    ["read_paper_pages", { paper_id: id("extended/twelve pages paper.pdf"), start_page: 1, end_page: 12 }],
    ["read_paper_pages", { paper_id: id("extended/scanned page paper.pdf"), start_page: 1, end_page: 2 }],
    ["read_paper_pages", { paper_id: id(GOLD), start_page: 3 }],
    ["read_paper_pages", { paper_id: id(GOLD), start_page: 3, max_chars: 600 }],
    ["get_paper_structure", { paper_id: id(ZH) }],
    ["get_paper_structure", { paper_id: id(GOLD) }],
    ["get_paper_structure", { paper_id: id("extended/truncated.pdf") }],
    ["get_paper_structure", { paper_id: id("blank.pdf") }],
    ["get_paper_references", { paper_id: id(GOLD) }],
    ["get_paper_references", { paper_id: id(ZH) }],
    ["get_paper_references", { paper_id: id("english paper.pdf") }],
    ["render_paper_page", { paper_id: id(GOLD), page: 4 }],
    ["render_paper_page", { paper_id: id("extended/scanned page paper.pdf"), page: 2 }],
    ["render_paper_page", { paper_id: id(ZH), page: 1 }],
    ["read_paper_pages", { paper_id: id(ZH), start_page: 2, max_chars: 500 }],
    ["search_papers", { query: "synthetic tracking", mode: "doc_and", ...(paperIdsFilter ? { paper_ids: paperIdsFilter } : {}) }],
    ["refresh_index", {}],
    ["refresh_index", {}],
  );
  return calls;
}

const runAll = (wire: Wire, calls: Array<[string, Record<string, unknown>]>): Promise<CallRecord[]> => Promise.all(calls.map(([name, args]) => wire.call(name, args)));

function checkClean(stderr: string, stdoutJunk: string[]): void {
  expect(stdoutJunk).toEqual([]); // stdout carries protocol only
  expect(stderr).not.toContain("unexpected tool failure");
  expect(stderr).not.toContain("publish_failed");
  expect(stderr).not.toContain("cache write failed");
}

/** every cache entry parses, belongs to the file name and passes validation; no temp files are left (unless allowed) */
function expectValidCache(cacheDir: string, expectedPapers?: number, allowTmp = false): void {
  const files = filesBelow(cacheDir);
  if (!allowTmp) expect(files.filter((f) => f.endsWith(".tmp"))).toEqual([]);
  const entries = files.filter((f) => f.startsWith("papers/") && f.endsWith(".json"));
  if (expectedPapers !== undefined) expect(entries).toHaveLength(expectedPapers);
  const seen = new Set<string>();
  for (const rel of entries) {
    const sha = rel.split("/").pop()!.split(".")[0]!;
    expect(rel.endsWith(`.${EXTRACT_VERSION}.json`)).toBe(true);
    expect(seen.has(sha)).toBe(false); // exactly one entry per paper
    seen.add(sha);
    const entry = JSON.parse(readFileSync(join(cacheDir, ...rel.split("/")), "utf8")) as Extraction;
    expect(validateExtraction(entry, sha), rel).toBeUndefined();
  }
}

function latency(records: CallRecord[]): { n: number; p50: number; p95: number; max: number } {
  const ms = records.map((r) => r.ms).sort((a, b) => a - b);
  const at = (q: number) => ms[Math.min(ms.length - 1, Math.floor(q * ms.length))] ?? 0;
  return { n: ms.length, p50: at(0.5), p95: at(0.95), max: ms.at(-1) ?? 0 };
}

const SETS = ["base", "extended"] as const;

describe("one process, cold cache", () => {
  let work: Work;
  let wire: Wire;
  let ids: Map<string, string>;

  beforeAll(async () => {
    work = makeWork("x-lit-conc-1-", [...SETS]);
    ids = idsFromDisk(work.pdfRoot, [ZH, GOLD, "english paper.pdf", "blank.pdf", "extended/overlong page.pdf", "extended/scanned page paper.pdf", "extended/twelve pages paper.pdf", "extended/truncated.pdf", "extended/two column paper.pdf"]);
    wire = await Wire.start(work.env);
  }, 60_000);

  afterAll(async () => {
    await wire?.close();
    removeWork(work);
  });

  it("32 mixed calls × 3 rounds issued at once all succeed and equal the serial reference", async () => {
    const calls = mixedCalls(ids);
    expect(calls).toHaveLength(32);
    const rounds: CallRecord[][] = [];
    for (let round = 1; round <= 3; round += 1) {
      const records = await runAll(wire, calls);
      expect(records).toHaveLength(32);
      for (const record of records) expectOk(record);
      rounds.push(records);
    }
    // the first round indexed the whole library from scratch under full concurrency
    const slow = latency(rounds[0]!);
    const fast = latency(rounds[2]!);
    expect(fast.p50).toBeLessThan(slow.p50); // warm: nothing is parsed again
    expect(fast.p95).toBeLessThan(5_000);
    // rounds agree with each other
    for (let i = 0; i < calls.length; i += 1) {
      const [name] = calls[i]!;
      if (name === "refresh_index") continue;
      expect(fingerprint(name, rounds[1]![i]!), `${name} #${i}`).toEqual(fingerprint(name, rounds[2]![i]!));
    }
    // ... and with a fresh process reading the same (now warm) cache serially
    const reference = await Wire.start(work.env);
    try {
      const serial = [];
      for (const [name, args] of calls) serial.push(await reference.call(name, args));
      for (let i = 0; i < calls.length; i += 1) {
        const [name] = calls[i]!;
        expectOk(serial[i]!);
        if (name === "refresh_index") continue;
        expect(fingerprint(name, serial[i]!), `${name} #${i}`).toEqual(fingerprint(name, rounds[0]![i]!));
      }
      expect(textOf(serial.at(-1)!)).toMatchObject({ parsed_now: 0, reused_from_cache: 13, cache: { write_errors: 0, last_error: null } });
    } finally {
      await reference.close();
    }
    expectValidCache(work.cacheDir, 13);
    checkClean(wire.stderr, wire.nonJsonStdout);
    console.info(`[concurrency] 32×3 mixed calls: cold round p50 ${slow.p50} ms / p95 ${slow.p95} ms / max ${slow.max} ms; warm round p50 ${fast.p50} ms / p95 ${fast.p95} ms`);
  }, 240_000);

  it("32 concurrent reads of the same page on a cold cache return one identical text", async () => {
    const cold = makeWork("x-lit-conc-same-", [...SETS]);
    const w = await Wire.start(cold.env);
    try {
      const gold = idsFromDisk(cold.pdfRoot, [GOLD]).get(GOLD)!;
      const records = await Promise.all(Array.from({ length: 32 }, () => w.call("read_paper_pages", { paper_id: gold, start_page: 3 })));
      const texts = new Set<string>();
      const versions = new Set<string>();
      for (const record of records) {
        expectOk(record);
        const page = (record.structured!.pages as Array<{ text: string }>)[0]!;
        texts.add(sha256(page.text));
        versions.add((record.structured!.source_version as { text_sha256_16: string }).text_sha256_16);
      }
      expect(texts.size).toBe(1);
      expect(versions.size).toBe(1);
      expect(w.stderr.match(/publishing .* retry/g)?.length ?? 0).toBe(0); // single-flight: one extraction, one write
      expectValidCache(cold.cacheDir, 1); // reads index only the paper they need
      checkClean(w.stderr, w.nonJsonStdout);
    } finally {
      await w.close();
      removeWork(cold);
    }
  }, 120_000);
});

describe("several server processes on one cache directory", () => {
  const works: Work[] = [];
  afterEach(async () => {
    for (const work of works.splice(0)) removeWork(work);
  });

  it("three servers index, read, search and force-refresh the same cold cache at the same time", async () => {
    const work = makeWork("x-lit-conc-3-", [...SETS]);
    works.push(work);
    const ids = idsFromDisk(work.pdfRoot, ALL_FIXTURES);
    expect(filesBelow(work.cacheDir)).toEqual([]); // cold
    const wires = await Promise.all([Wire.start(work.env), Wire.start(work.env), Wire.start(work.env)]);
    const [w0, w1, w2] = wires as [Wire, Wire, Wire];
    try {
      const calls = mixedCalls(ids, [ids.get(GOLD)!, ids.get("english paper.pdf")!]);
      const [a, b, c] = await Promise.all([
        (async () => {
          const refresh = w0.call("refresh_index", {});
          const rest = runAll(w0, calls.slice(0, 16));
          return [await refresh, ...(await rest)];
        })(),
        (async () => {
          const force = w1.call("refresh_index", { force: true });
          const rest = runAll(w1, calls.slice(16));
          return [await force, ...(await rest)];
        })(),
        (async () => [await w2.call("refresh_index", { force: true }), ...(await runAll(w2, [...calls].reverse()))])(),
      ]);
      const groups: Array<[string, CallRecord[]]> = [["process A", a], ["process B", b], ["process C", c]];
      for (const [index, [label, records]] of groups.entries()) {
        expect(records).toHaveLength(index === 0 ? 17 : index === 1 ? 17 : 33);
        for (const record of records) expect(record.ok, `${label} ${record.name}: ${JSON.stringify(record.error)}`).toBe(true);
      }
      // every process ends up with the same picture of the library
      const lists = await Promise.all(wires.map((w) => w.call("list_papers", {})));
      for (const list of lists) expect(fingerprint("list_papers", list)).toEqual(fingerprint("list_papers", lists[0]!));
      expect(textOf(lists[0]!)).toMatchObject({ total: 13, scope: { library: { ok: 7, partial: 3, failed: 3 }, index: { stale: false } } });
      const searches = await Promise.all(wires.map((w) => w.call("search_papers", { query: "occlusion" })));
      for (const search of searches) expect(fingerprint("search_papers", search)).toEqual(fingerprint("search_papers", searches[0]!));
      const stats = wires.map((w) => ({ retries: w.stderr.match(/retry \d+ after (EPERM|EBUSY|EACCES|EEXIST|ENOTEMPTY)/g)?.length ?? 0, lost: w.stderr.match(/retry \d+ after ENOENT/g)?.length ?? 0 }));
      console.info(`[concurrency] 3 processes on one cold cache: publish retries per process ${stats.map((s) => s.retries).join("/")} (EPERM/EBUSY…), ${stats.map((s) => s.lost).join("/")} (lost to identical content)`);
    } finally {
      for (const w of wires) await w.close();
    }
    for (const w of wires) checkClean(w.stderr, w.nonJsonStdout);
    expectValidCache(work.cacheDir, 13);
  }, 240_000);

  it("a process killed in the middle of indexing leaves no damaged entry; its temp files are swept later", async () => {
    const work = makeWork("x-lit-conc-kill-", [...SETS]);
    works.push(work);
    const victim = await Wire.start(work.env);
    const survivor = await Wire.start(work.env);
    const ids = idsFromDisk(work.pdfRoot, [ZH, GOLD, "english paper.pdf", "blank.pdf", "extended/overlong page.pdf", "extended/scanned page paper.pdf", "extended/twelve pages paper.pdf", "extended/truncated.pdf", "extended/two column paper.pdf"]);
    // the victim starts a heavy batch and is killed while it runs
    void runAll(victim, [
      ["refresh_index", {}],
      ["read_paper_pages", { paper_id: ids.get("extended/overlong page.pdf"), start_page: 1, max_chars: 60_000 }],
      ...Array.from({ length: 12 }, () => ["refresh_index", { force: true }] as [string, Record<string, unknown>]),
    ]).catch(() => undefined);
    const survivorBatch = runAll(survivor, mixedCalls(ids));
    await new Promise((r) => setTimeout(r, 500));
    await victim.crash();
    const records = await survivorBatch;
    for (const record of records) expectOk(record);
    // the survivor saw every call through, and nothing published under a final name is damaged
    expectValidCache(work.cacheDir, 13, true);
    const oldStamp = (Date.now() - 2 * 3_600_000) / 1000;
    // what the victim left behind is debris by definition (its owner is dead); age it as if the crash was two hours ago
    const leftovers = filesBelow(work.cacheDir).filter((f) => f.endsWith(".tmp"));
    console.info(`[concurrency] killed process left ${leftovers.length} temporary file(s)`);
    for (const rel of leftovers) utimesSync(join(work.cacheDir, ...rel.split("/")), oldStamp, oldStamp);
    // stale temporary files are removed once they are older than one hour; younger ones are left alone
    const papersDir = join(work.cacheDir, "papers");
    const stale = join(papersDir, `deadbeef.${EXTRACT_VERSION}.json.1234567890ab.tmp`);
    const youngRel = `papers/cafebabe.${EXTRACT_VERSION}.json.abcdef012345.tmp`;
    const legacyRel = "manifests/legacy-manifest.json.1234.1700000000000.tmp";
    writeFileSync(stale, "{half-written");
    utimesSync(stale, oldStamp, oldStamp);
    writeFileSync(join(work.cacheDir, ...youngRel.split("/")), "{being written by a live process");
    writeFileSync(join(work.cacheDir, ...legacyRel.split("/")), "{}"); // the naming used before 0.3.0
    utimesSync(join(work.cacheDir, ...legacyRel.split("/")), oldStamp, oldStamp);
    const next = await Wire.start(work.env);
    try {
      expectOk(await next.call("list_papers", {}));
      expect(filesBelow(work.cacheDir).filter((f) => f.endsWith(".tmp"))).toEqual([youngRel]);
      expect(next.stderr).toContain(`removed ${leftovers.length + 2} stale temporary file(s)`);
      expect(textOf(await next.call("refresh_index", {}))).toMatchObject({ reused_from_cache: 13 });
      expectValidCache(work.cacheDir, 13, true);
      checkClean(next.stderr, next.nonJsonStdout);
      checkClean(survivor.stderr, survivor.nonJsonStdout);
    } finally {
      await next.close();
      await survivor.close();
    }
  }, 240_000);

  it("corrupted cache files are detected, parsed again and replaced; the text is the reference text", async () => {
    const work = makeWork("x-lit-conc-corrupt-", [...SETS]);
    works.push(work);
    const shas = shasFromDisk(work.pdfRoot, [...ALL_FIXTURES, "broken.pdf"]);
    const ids = new Map([...shas].map(([rel, sha]) => [rel, `p${sha.slice(0, 16)}`]));
    const cacheFile = (path: string) => join(work.cacheDir, "papers", `${shas.get(path)}.${EXTRACT_VERSION}.json`);
    const reference = new Map<string, unknown>();
    const first = await Wire.start(work.env);
    try {
      for (const [name, args] of mixedCalls(ids)) {
        const record = await first.call(name, args);
        expectOk(record);
        reference.set(`${name} ${JSON.stringify(args)}`, fingerprint(name, record));
      }
      expectValidCache(work.cacheDir, 13);
    } finally {
      await first.close();
    }
    // (a) not JSON
    writeFileSync(cacheFile(ZH), "{\"extractVersion\": \"x1-w4-r5.pt-v4n3\", \"pages\": [");
    // (b) the entry of another paper under this paper's name
    copyFileSync(cacheFile(GOLD), cacheFile("english paper.pdf"));
    // (c) one changed character in a page text (the page hash no longer matches)
    const tamperedFile = cacheFile("extended/two column paper.pdf");
    const tampered = JSON.parse(readFileSync(tamperedFile, "utf8")) as Extraction;
    tampered.pages[0]!.text = `${tampered.pages[0]!.text}X`;
    writeFileSync(tamperedFile, JSON.stringify(tampered));
    // (d) a truncated file (a writer that died half-way, under the final name)
    const cut = readFileSync(cacheFile("extended/truncated.pdf"), "utf8");
    writeFileSync(cacheFile("extended/truncated.pdf"), cut.slice(0, Math.floor(cut.length / 2)));
    // (e) a failure record with pages (impossible: damaged)
    const failure = cacheFile("broken.pdf");
    const failureEntry = JSON.parse(readFileSync(failure, "utf8")) as Extraction;
    (failureEntry as { pages: unknown[] }).pages = [{ page: 1, text: "x", text_sha256: "0".repeat(64), flags: [], chars: 1, imageCount: 0 }];
    writeFileSync(failure, JSON.stringify(failureEntry));

    const second = await Wire.start(work.env);
    try {
      const list = textOf(await second.call("list_papers", {}));
      expect(list).toMatchObject({ total: 13, scope: { library: { ok: 7, partial: 3, failed: 3 } } });
      const refreshed = textOf(await second.call("refresh_index", {}));
      expect(refreshed).toMatchObject({ status: "partial", parsed_now: 0, reused_from_cache: 13, cache: { write_errors: 0, last_error: null } });
      for (const [name, args] of mixedCalls(ids)) {
        const record = await second.call(name, args);
        expectOk(record);
        if (name === "refresh_index") continue; // timing-dependent counters
        expect(fingerprint(name, record), `${name} ${JSON.stringify(args)}`).toEqual(reference.get(`${name} ${JSON.stringify(args)}`));
      }
      const stderr = second.stderr;
      expect(stderr).toContain("is not valid JSON");
      expect(stderr).toContain("for another version or paper");
      expect(stderr).toContain("does not match its hash");
      expect(stderr).toContain("a damaged failure record");
      expect(stderr.match(/parsing the PDF again/g)).toHaveLength(5);
      expect(stderr).not.toContain("unexpected tool failure");
      // a third process finds a fully valid cache
      const third = await Wire.start(work.env);
      try {
        expect(textOf(await third.call("refresh_index", {}))).toMatchObject({ reused_from_cache: 13, parsed_now: 0 });
        expect(third.stderr).not.toContain("parsing the PDF again");
      } finally {
        await third.close();
      }
    } finally {
      await second.close();
    }
    expectValidCache(work.cacheDir, 13);
  }, 240_000);

  it("an unwritable cache only costs speed: results are right, the failure is counted and explained", async () => {
    const work = makeWork("x-lit-conc-readonly-", ["base"]);
    works.push(work);
    // a regular file where the cache wants its `papers` directory
    mkdirSync(work.cacheDir, { recursive: true });
    writeFileSync(join(work.cacheDir, "papers"), "not a directory");
    const w = await Wire.start(work.env);
    try {
      const list = textOf(await w.call("list_papers", {}));
      expect(list).toMatchObject({ total: 5, scope: { library: { ok: 2, partial: 1, failed: 2 } } });
      const ids = idsFromDisk(work.pdfRoot, [ZH]);
      const page = textOf(await w.call("read_paper_pages", { paper_id: ids.get(ZH), start_page: 1 }));
      expect(page.pages[0].text.replace(/\s+/g, "")).toContain("卡尔曼滤波");
      expect(textOf(await w.call("search_papers", { query: "卡尔曼滤波" })).hits.map((h: { page: number }) => h.page)).toEqual([1, 3]); // body text and a reference title
      const refreshed = textOf(await w.call("refresh_index", {}));
      expect(refreshed.cache.write_errors).toBeGreaterThanOrEqual(3); // one per document that was parsed (failures are cached too)
      expect(refreshed.cache.last_error).toMatch(/ENOTDIR|EEXIST|EACCES|EPERM|ENOENT|publish_failed|could not publish/);
      expect(w.stderr).toContain("cache write failed");
      expect(w.stderr).toContain("serving from memory");
      expect(w.stderr).not.toContain("unexpected tool failure");
    } finally {
      await w.close();
    }
  }, 120_000);

  it("a rescan that fails keeps the previous index in service and says so; a real corpus change is a new generation", async () => {
    const work = makeWork("x-lit-conc-stale-", ["base"]);
    works.push(work);
    const w = await Wire.start(work.env);
    const away = `${work.pdfRoot}-away`;
    try {
      const before = textOf(await w.call("list_papers", {}));
      expect(before.scope.index).toMatchObject({ generation: 1, stale: false });
      expect(before.total).toBe(5);
      const zhSha = shasFromDisk(work.pdfRoot, [ZH]).get(ZH)!;
      const zh = `p${zhSha.slice(0, 16)}`;
      const pageBefore = (await readWhole(w, zh, 2))[0]!.text;

      // the folder disappears
      renameSync(work.pdfRoot, away);
      const failed = await w.call("refresh_index", {});
      const parsed = expectError(failed, "pdf_root_missing");
      expect(parsed.retained_index).toMatchObject({ generation: 1, papers: 5 });
      expect(parsed.message).toContain("still served");
      // the other tools keep answering from the retained snapshot and flag it
      const during = textOf(await w.call("list_papers", {}));
      expect(during).toMatchObject({ total: 5, scope: { index: { generation: 1, stale: true } } });
      expect(textOf(await w.call("read_paper_pages", { paper_id: zh, start_page: 2 }))).toMatchObject({ index_stale: true, source_version: { sha256: zhSha } });
      expect((await readWhole(w, zh, 2))[0]!.text).toBe(pageBefore);
      expect(textOf(await w.call("search_papers", { query: "卡尔曼滤波" }))).toMatchObject({ total_hit_pages: 2, scope: { index: { stale: true } } });
      // rendering needs the PDF bytes, which are gone: reported as such, never substituted
      expectError(await w.call("render_paper_page", { paper_id: zh, page: 2 }), "file_changed");
      // a process that starts with no folder and no previous index has nothing to serve
      const late = await Wire.start(work.env);
      try {
        expectError(await late.call("list_papers", {}), "pdf_root_missing");
        expect(late.stderr).toContain("PDF root not accessible");
      } finally {
        await late.close();
      }

      // the folder comes back: everything is as before
      renameSync(away, work.pdfRoot);
      expectOk(await w.call("refresh_index", {}));
      expect(textOf(await w.call("list_papers", {}))).toMatchObject({ total: 5, scope: { index: { generation: 1, stale: false } } });
      expect((await readWhole(w, zh, 2))[0]!.text).toBe(pageBefore);

      // a normal corpus update: more PDFs -> a new generation; old paper ids and texts stay valid
      execFileSync(PYTHON, [FIXTURES, work.pdfRoot, "extended"]);
      const gold = idsFromDisk(work.pdfRoot, [GOLD]).get(GOLD)!;
      expect(textOf(await w.call("refresh_index", {}))).toMatchObject({ files_found: 14, unique_papers: 13, duplicate_files: 1, parsed_now: 8, reused_from_cache: 5 });
      expect(textOf(await w.call("list_papers", {}))).toMatchObject({ total: 13, scope: { index: { generation: 2, stale: false } } });
      expect((await readWhole(w, zh, 2))[0]!.text).toBe(pageBefore);
      rmSync(join(work.pdfRoot, "extended"), { recursive: true, force: true });
      expectOk(await w.call("refresh_index", {}));
      expect(textOf(await w.call("list_papers", {}))).toMatchObject({ total: 5, scope: { index: { generation: 3, stale: false } } });
      expectError(await w.call("get_paper_structure", { paper_id: gold }), "unknown_paper_id");
      expect((await readWhole(w, zh, 2))[0]!.text).toBe(pageBefore);
      checkClean(w.stderr, w.nonJsonStdout);
    } finally {
      await w.close();
      rmSync(away, { recursive: true, force: true });
    }
  }, 180_000);
});
