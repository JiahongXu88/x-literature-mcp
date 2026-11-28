/**
 * Guards for the agent-first install path: the README must stay self-contained for an
 * AI agent, must not leak machine-specific paths, and scripts/doctor.mjs must work.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..");
const README = readFileSync(join(ROOT, "README.md"), "utf8");
const TOOLS = ["get_paper_references", "get_paper_structure", "list_papers", "read_paper_pages", "refresh_index", "render_paper_page", "search_papers"];

function doctor(args: string[]): { status: number | null; stdout: string } {
  const r = spawnSync(process.execPath, [join(ROOT, "scripts", "doctor.mjs"), ...args], { encoding: "utf8", timeout: 120_000 });
  return { status: r.status, stdout: r.stdout };
}

describe("README agent install section", () => {
  it("comes right after the project description and carries the copy-paste request", () => {
    const agent = README.indexOf("## Install with an AI Agent");
    expect(agent).toBeGreaterThan(0);
    expect(agent).toBeLessThan(README.indexOf("## Agent installation checklist"));
    expect(agent).toBeLessThan(README.indexOf("## Manual install"));
    expect(README).toContain("请帮我安装 https://github.com/JiahongXu88/x-literature-mcp 。");
    expect(README).toContain("not a hosted service");
  });

  it("covers every step and host the checklist promises", () => {
    for (const heading of ["Step 0", "Step 1", "Step 2", "Step 3", "Step 4", "Step 5", "Step 6", "Step 7", "#### Claude Code", "#### Codex CLI", "#### Gemini CLI", "#### Cursor", "#### VS Code / GitHub Copilot"]) {
      expect(README).toContain(heading);
    }
    for (const command of ["claude mcp add --scope user x-literature", "codex mcp add x-literature", "gemini mcp add --scope user", "claude mcp list", "codex mcp list", "gemini mcp list", "X_LIT_PYTHON", "doctor.mjs --self-test"]) {
      expect(README).toContain(command);
    }
    for (const tool of TOOLS) expect(README).toContain(`\`${tool}\``);
  });

  it("uses placeholders only, no machine-specific paths or personal e-mail addresses", () => {
    for (const file of ["README.md", "README.zh-CN.md", "docs/AGENT_INSTALL.md", "docs/PUBLIC_DISCOVERY_DESIGN.md", ".mcp.json.example", "scripts/doctor.mjs"]) {
      const text = readFileSync(join(ROOT, file), "utf8");
      expect(text, file).not.toMatch(/[A-Z]:[\\/](Projects|Tmp|Reports)[\\/]/i);
      expect(text, file).not.toMatch(/@qq\.com|zphz/i);
    }
  });

  it("keeps the Chinese README in step with the English one: every tool, the opt-in switch, both directions of the link", () => {
    const zh = readFileSync(join(ROOT, "README.zh-CN.md"), "utf8");
    for (const tool of [...TOOLS, "discover_public_papers", "count_public_papers", "trace_public_citations", "resolve_public_paper", "download_oa_pdf"]) {
      expect(zh, tool).toContain(`\`${tool}\``);
    }
    // the optional feature is off by default in both languages, and the Chinese page says what leaves the machine
    expect(zh).toContain("`X_LIT_DISCOVERY`");
    expect(zh).toContain("`X_LIT_OA_DOWNLOAD_DIR`");
    expect(zh.indexOf("默认关闭")).toBeGreaterThan(0);
    expect(zh.indexOf("离开本机")).toBeGreaterThan(0);
    expect(zh).toContain("](README.md)");
    expect(README).toContain("](README.zh-CN.md)");
  });
});

describe("scripts/doctor.mjs", () => {
  it("self-test starts the server over stdio twice: every tool once from a cold cache, then a cached read", () => {
    const r = doctor(["--self-test", "--json"]);
    expect(r.status).toBe(0);
    const report = JSON.parse(r.stdout);
    expect(report.ok).toBe(true);
    const selfTest = report.checks.self_test;
    expect(selfTest.tools).toEqual(TOOLS);
    expect(selfTest.server.name).toBe("x-literature");
    expect(selfTest.output_schema).toBe(true);
    expect(selfTest.structured_content).toBe(true);
    expect(selfTest.steps.map((s: { tool: string }) => s.tool)).toEqual([
      "list_papers",
      "get_paper_structure",
      "read_paper_pages",
      "search_papers",
      "get_paper_references",
      "render_paper_page",
      "refresh_index",
      "read_paper_pages",
    ]);
    expect(selfTest.steps[2]).toMatchObject({ text_ok: true, page_numbering: "1-based physical PDF page index" });
    expect(selfTest.steps[3]).toMatchObject({ status: "ok", hits: 1 });
    expect(selfTest.steps[5]).toMatchObject({ image: "image/png" });
    expect(selfTest.steps[7]).toMatchObject({ from_cache: true, text_sha256_16: selfTest.steps[2].text_sha256_16 });
    expect(report.register.args).toEqual([join(ROOT, "dist", "server.js")]);
    expect(report.register.env.X_LIT_PYTHON).toBeTruthy();
  });

  it("reports a missing outputSchema (a server that was not rebuilt) instead of passing", () => {
    // the check lives in the doctor's smoke step: a server without object output schemas must fail it
    const source = readFileSync(join(ROOT, "scripts", "doctor.mjs"), "utf8");
    expect(source).toContain("tools without an object outputSchema");
    expect(source).toContain("text block and structuredContent differ");
  });

  it("rejects a relative PDF folder and bad arguments", () => {
    expect(doctor(["--pdf-root", "relative/papers", "--json"]).status).toBe(1);
    expect(doctor(["--no-such-flag"]).status).toBe(2);
  });

  it("ignores the optional-feature settings of the shell: the default checks describe the default server", () => {
    const r = spawnSync(process.execPath, [join(ROOT, "scripts", "doctor.mjs"), "--self-test", "--json"], {
      encoding: "utf8",
      timeout: 120_000,
      env: { ...process.env, X_LIT_DISCOVERY: "all", X_LIT_OA_DOWNLOAD_DIR: join(tmpdir(), "x-lit-doctor-never-created") },
    });
    expect(r.status).toBe(0);
    const report = JSON.parse(r.stdout);
    expect(report.checks.self_test.tools).toEqual(TOOLS);
    expect(report.checks.self_test.stdout_protocol_only).toBe(true);
    expect(report.checks.self_test.setting_warnings).toEqual([]);
    expect(report.register.env.X_LIT_DISCOVERY).toBeUndefined();
    expect(report.register.env.X_LIT_OA_DOWNLOAD_DIR).toBeUndefined();
  });

  it("checks the optional public-discovery tools when asked, without sending a request to any public API", () => {
    const LOOKUPS = ["count_public_papers", "discover_public_papers", "resolve_public_paper", "trace_public_citations"];
    const report = JSON.parse(doctor(["--with-discovery", "--json"]).stdout);
    expect(report.ok).toBe(true);
    expect(report.checks.discovery).toMatchObject({
      ok: true,
      providers: ["openalex", "crossref", "arxiv"],
      optional_tools: LOOKUPS,
      download_dir: null,
      // the only calls are refused by the server for invalid arguments, before anything is sent
      calls_refused_locally: ["discover_public_papers (invalid_arguments)", "resolve_public_paper (invalid_arguments)"],
      requests_to_public_apis: 0,
      stdout_protocol_only: true,
    });
    expect(report.register.env.X_LIT_DISCOVERY).toBe("openalex,crossref,arxiv");
    expect(report.register.env.X_LIT_OA_DOWNLOAD_DIR).toBeUndefined();

    const work = mkdtempSync(join(tmpdir(), "x-lit-doctor-test-"));
    try {
      // a folder outside the library: the download tool is added, the papers are not indexed
      const outside = JSON.parse(doctor(["--with-discovery", "--download-dir", join(work, "oa"), "--json"]).stdout);
      expect(outside.ok).toBe(true);
      expect(outside.checks.discovery.optional_tools).toEqual([...LOOKUPS, "download_oa_pdf"].sort());
      expect(outside.checks.discovery.calls_refused_locally).toContain("download_oa_pdf (invalid_arguments)");
      expect(outside.checks.download_dir).toMatchObject({ ok: true, path: join(work, "oa"), exists: false, effect: expect.stringContaining("outside the library") });
      expect(outside.register.env.X_LIT_OA_DOWNLOAD_DIR).toBe(join(work, "oa"));
      // a folder inside the PDF folder: downloaded papers become part of the library
      const inside = JSON.parse(doctor(["--pdf-root", work, "--with-discovery", "--download-dir", join(work, "_oa"), "--json"]).stdout);
      expect(inside.ok).toBe(true);
      expect(inside.checks.download_dir).toMatchObject({ ok: true, inside_pdf_root: true, effect: expect.stringContaining("part of the library") });
      // a relative folder is refused, and so is a cache folder inside the download folder
      expect(JSON.parse(doctor(["--with-discovery", "--download-dir", "relative", "--json"]).stdout).checks.download_dir).toMatchObject({ ok: false, fix: "Use an absolute path" });
      expect(JSON.parse(doctor(["--with-discovery", "--download-dir", work, "--cache-dir", join(work, "cache"), "--json"]).stdout).checks.download_dir).toMatchObject({ ok: false, fix: expect.stringContaining("cache folder") });
      expect(doctor(["--download-dir", join(work, "oa"), "--json"]).status).toBe(2);
      expect(existsSync(join(work, "oa"))).toBe(false);
      expect(existsSync(join(work, "_oa"))).toBe(false);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
