import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { configFromEnv } from "../src/library.js";

const ROOT = resolve(tmpdir(), "x-lit-config-root");
const LEGACY_ROOT = resolve(tmpdir(), "x-lit-config-legacy");

describe("configFromEnv", () => {
  it("reads X_LIT_* variables", () => {
    const cache = resolve(tmpdir(), "x-lit-config-cache");
    const config = configFromEnv({ X_LIT_PDF_ROOT: ROOT, X_LIT_CACHE_DIR: cache, X_LIT_PYTHON: "py-x" });
    expect(config.pdfRoot).toBe(ROOT);
    expect(config.cacheDir).toBe(cache);
    expect(config.python).toBe("py-x");
  });

  it("defaults the cache to <tmp>/x-literature-mcp-cache", () => {
    expect(configFromEnv({ X_LIT_PDF_ROOT: ROOT }).cacheDir).toBe(resolve(join(tmpdir(), "x-literature-mcp-cache")));
  });

  it("no longer accepts MOT_LIT_*: 0.2.0 deprecated them, 0.3.0 stops reading them and says why", () => {
    expect(() => configFromEnv({ MOT_LIT_PDF_ROOT: LEGACY_ROOT, MOT_LIT_PYTHON: "py-legacy" })).toThrow(
      /MOT_LIT_PDF_ROOT is no longer read \(removed in 0\.3\.0\): rename the variable to X_LIT_PDF_ROOT/,
    );
    // an unrelated leftover MOT_LIT_* variable does not block a correctly configured server
    expect(configFromEnv({ X_LIT_PDF_ROOT: ROOT, MOT_LIT_CACHE_DIR: resolve(tmpdir(), "x-lit-config-legacy-cache") }).cacheDir).toBe(
      resolve(join(tmpdir(), "x-literature-mcp-cache")),
    );
  });

  it("names X_LIT_PDF_ROOT when the root is missing or relative", () => {
    expect(() => configFromEnv({})).toThrow("X_LIT_PDF_ROOT is not set");
    expect(() => configFromEnv({ X_LIT_PDF_ROOT: "relative/dir" })).toThrow("X_LIT_PDF_ROOT must be an absolute path");
  });
});
