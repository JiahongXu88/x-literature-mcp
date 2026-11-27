/**
 * Cache storage primitives. No locks, no database, no daemon.
 *
 * Design:
 *  - Derived files are content-addressed (key = SHA-256 of the PDF + extractor
 *    version), so they are immutable: once published, a file is never rewritten
 *    with different content unless it is corrupt. Concurrent readers can therefore
 *    never observe a half-written or replaced file.
 *  - Publication = write a uniquely named temporary file in the same directory,
 *    then rename it into place. Same directory = same volume, so the rename is
 *    atomic, and the unique name cannot collide with another writer's file.
 *  - Several server processes may share one cache directory. On Windows a rename
 *    fails with EPERM/EBUSY while another process holds the target open, so a
 *    failed rename is retried a few times with backoff; if, meanwhile, another
 *    process published byte-identical content, the race is simply lost and the
 *    temporary file is discarded.
 *  - Nothing here is required for correctness: the cache only saves work. A
 *    write that ultimately fails raises StoreError and the caller decides.
 */

import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

export class StoreError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly cause: unknown,
  ) {
    super(message);
  }
}

export type ReadResult<T> = { status: "ok"; value: T } | { status: "absent" } | { status: "corrupt"; message: string } | { status: "error"; code: string; message: string };

export type PublishOutcome = "published" | "present" | "replaced";

/** Windows reports these while another process has the target or temp file open; all are transient. */
const RETRYABLE = new Set(["EPERM", "EBUSY", "EACCES", "ENOTEMPTY", "EEXIST"]);
const BACKOFF_MS = [5, 15, 40, 100, 200, 400];
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : undefined;
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readText(path: string): Promise<ReadResult<string>> {
  try {
    return { status: "ok", value: await readFile(path, "utf8") };
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") return { status: "absent" };
    return { status: "error", code: code ?? "read_error", message: errorText(error) };
  }
}

/** Read and JSON-parse a file. Never throws; `corrupt` = the bytes are not valid JSON. */
export async function readJsonFile<T>(path: string): Promise<ReadResult<T>> {
  const text = await readText(path);
  if (text.status !== "ok") return text;
  try {
    return { status: "ok", value: JSON.parse(text.value) as T };
  } catch (error) {
    return { status: "corrupt", message: errorText(error) };
  }
}

function tmpPathFor(path: string): string {
  return `${path}.${randomBytes(6).toString("hex")}.tmp`;
}

/**
 * Publish an immutable file. Returns `present` when a file with the same content already
 * exists (or won a race). If a file with DIFFERENT content exists, it is kept unless
 * `replace` is true (the caller uses this for corrupt files).
 */
export async function publishImmutable(
  path: string,
  content: string,
  options: { replace?: boolean; log?: (line: string) => void } = {},
): Promise<PublishOutcome> {
  await mkdir(dirname(path), { recursive: true });
  const before = await readText(path);
  if (before.status === "ok") {
    if (before.value === content) return "present";
    if (options.replace !== true) {
      options.log?.(`cache: ${basename(path)} already exists with different content; keeping the published file`);
      return "present";
    }
  }
  const tmp = tmpPathFor(path);
  let tmpExists = false;
  try {
    await writeFile(tmp, content, { encoding: "utf8", flag: "wx" });
    tmpExists = true;
    for (let attempt = 0; ; attempt += 1) {
      // another writer may have published the same content while this temp file was written
      const seen = await readText(path);
      if (seen.status === "ok" && seen.value === content) return "present";
      try {
        await rename(tmp, path);
        tmpExists = false;
        return before.status === "ok" ? "replaced" : "published";
      } catch (error) {
        const code = errorCode(error);
        if (code === "ENOENT") {
          // the temp file vanished (or the directory was removed and recreated): recreate and retry
          await mkdir(dirname(path), { recursive: true });
          try {
            await writeFile(tmp, content, { encoding: "utf8", flag: "wx" });
            tmpExists = true;
          } catch (again) {
            if (errorCode(again) !== "EEXIST") throw again;
          }
        } else if (RETRYABLE.has(code ?? "") !== true) {
          throw error;
        }
        const now = await readText(path);
        if (now.status === "ok" && now.value === content) return "present"; // lost the race to identical content
        if (attempt >= BACKOFF_MS.length) {
          throw new StoreError("publish_failed", `could not publish ${basename(path)} (${code ?? "unknown error"})`, error);
        }
        options.log?.(`cache: publishing ${basename(path)} retry ${attempt + 1} after ${code}`);
        await sleep(BACKOFF_MS[attempt]! * (0.7 + Math.random() * 0.6));
      }
    }
  } finally {
    if (tmpExists) await unlink(tmp).catch(() => undefined);
  }
}

/**
 * Publish a mutable memo file (the hash manifest). Best effort: returns `failed`
 * instead of throwing, because a missing memo only costs a re-hash later.
 */
export async function publishMemo(path: string, content: string): Promise<"written" | "unchanged" | "failed"> {
  const tmp = tmpPathFor(path);
  let tmpExists = false;
  try {
    await mkdir(dirname(path), { recursive: true });
    const before = await readText(path);
    if (before.status === "ok" && before.value === content) return "unchanged";
    await writeFile(tmp, content, { encoding: "utf8", flag: "wx" });
    tmpExists = true;
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(tmp, path);
        tmpExists = false;
        return "written";
      } catch (error) {
        if (attempt >= 2 || RETRYABLE.has(errorCode(error) ?? "") !== true) return "failed";
        await sleep(10 * (attempt + 1) * (0.7 + Math.random() * 0.6));
      }
    }
  } catch {
    return "failed";
  } finally {
    if (tmpExists) await unlink(tmp).catch(() => undefined);
  }
}

/**
 * Remove leftover `*.tmp` files (written by a process that crashed mid-write).
 * Only files directly inside the given directories, and only when older than
 * `olderThanMs`, so temp files of live processes are never touched.
 */
export async function sweepStaleTmp(dirs: string[], olderThanMs: number): Promise<{ removed: number; failed: number }> {
  const result = { removed: 0, failed: 0 };
  const now = Date.now();
  for (const dir of dirs) {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (/\.tmp$/i.test(name) !== true) continue;
      const full = join(dir, name);
      try {
        const st = await stat(full);
        if (!st.isFile() || now - st.mtimeMs < olderThanMs) continue;
        await unlink(full);
        result.removed += 1;
      } catch {
        result.failed += 1;
      }
    }
  }
  return result;
}
