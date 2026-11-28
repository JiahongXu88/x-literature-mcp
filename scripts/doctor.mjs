#!/usr/bin/env node
/**
 * Install check for X Literature MCP. Read-only with respect to your files:
 * it never edits MCP client configuration, never deletes caches and never
 * uploads anything. It only
 *   - checks Node.js, the build output and a Python interpreter with PyMuPDF,
   - optionally starts the built server over stdio and calls its tools
 *     (`--self-test` on a throw-away PDF in a fresh temp folder that is removed
 *     afterwards: list → structure → read → search → references → render → refresh in
 *     one session, then a second session that must reuse the cache; `--pdf-root` on your
 *     own folder, which builds the normal cache),
 *   - verifies the result contract: every tool has an object outputSchema, and every
 *     result is one JSON object, identical in the text block and in structuredContent,
 *   - with `--with-discovery`: starts the server with the optional public-discovery tools
 *     switched on and checks which tools it offers and how they are annotated
 *     (`--download-dir DIR` adds the open-access download tool). No request is sent to any
 *     public API: the only tool call is one with invalid arguments, which is refused locally.
 *     Without these flags the optional settings of your shell are ignored, so the checks
 *     describe the server as it behaves by default,
 *   - prints the absolute paths to put into an MCP client configuration.
 *
 * Usage: node scripts/doctor.mjs [--self-test] [--pdf-root DIR] [--cache-dir DIR]
 *                                [--python EXE] [--timeout SECONDS]
 *                                [--with-discovery] [--download-dir DIR] [--json]
 * Exit code: 0 = all requested checks passed, 1 = a check failed, 2 = bad usage.
 */

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = join(ROOT, "dist", "server.js");
const EXPECTED_TOOLS = ["get_paper_references", "get_paper_structure", "list_papers", "read_paper_pages", "refresh_index", "render_paper_page", "search_papers"];
/** the optional tools (public APIs, network): four lookups, and one more with a download folder */
const OPTIONAL_LOOKUP_TOOLS = ["count_public_papers", "discover_public_papers", "resolve_public_paper", "trace_public_citations"];
const OPTIONAL_DOWNLOAD_TOOL = "download_oa_pdf";
const OPTIONAL_ANNOTATIONS = {
  lookup: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  download: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
};
const PROVIDERS = "openalex,crossref,arxiv";
/** settings of the optional feature that a shell may carry; the default checks run without them */
const OPTIONAL_SETTING = /^X_LIT_(DISCOVERY|OA_DOWNLOAD|OPENALEX)/;
const WIN = process.platform === "win32";

function parseArgs(argv) {
  const opts = { selfTest: false, json: false, pdfRoot: undefined, cacheDir: undefined, python: undefined, timeout: 600, withDiscovery: false, downloadDir: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) usage(`${arg} needs a value`);
      return v;
    };
    if (arg === "--self-test") opts.selfTest = true;
    else if (arg === "--with-discovery") opts.withDiscovery = true;
    else if (arg === "--download-dir") opts.downloadDir = value();
    else if (arg === "--json") opts.json = true;
    else if (arg === "--pdf-root") opts.pdfRoot = value();
    else if (arg === "--cache-dir") opts.cacheDir = value();
    else if (arg === "--python") opts.python = value();
    else if (arg === "--timeout") opts.timeout = Number(value());
    else if (arg === "-h" || arg === "--help") usage();
    else usage(`unknown argument: ${arg}`);
  }
  if (!(opts.timeout > 0)) usage("--timeout must be a positive number of seconds");
  if (opts.downloadDir !== undefined && !opts.withDiscovery) usage("--download-dir needs --with-discovery");
  return opts;
}

function usage(message) {
  if (message) process.stderr.write(`doctor: ${message}\n`);
  process.stderr.write("usage: node scripts/doctor.mjs [--self-test] [--pdf-root DIR] [--cache-dir DIR] [--python EXE] [--timeout SECONDS] [--with-discovery] [--download-dir DIR] [--json]\n");
  process.exit(message ? 2 : 0);
}

/** the process environment without the optional-feature settings */
function baseEnvironment() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) if (!OPTIONAL_SETTING.test(key)) env[key] = value;
  return env;
}

/** a path as the file system names it: links and short names resolved for the part that exists (the server compares folders this way too) */
function asNamed(path) {
  let current = resolve(path);
  const tail = [];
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

/** whether `candidate` is `root` itself or below it */
function isInside(root, candidate) {
  const rel = relative(asNamed(root), asNamed(candidate));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

const PY_PROBE = "import json, sys\ntry:\n    import pymupdf\n    v = getattr(pymupdf, '__version__', None) or getattr(pymupdf, 'VersionBind', 'unknown')\nexcept Exception as e:\n    v = None\nprint(json.dumps({'executable': sys.executable, 'python': '%d.%d.%d' % sys.version_info[:3], 'ok_version': sys.version_info >= (3, 9), 'pymupdf': v}))";

function probePython(exe) {
  try {
    const out = execFileSync(exe, ["-I", "-c", PY_PROBE], { encoding: "utf8", timeout: 60_000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    return { candidate: exe, ...JSON.parse(out.trim().split(/\r?\n/).pop()) };
  } catch (error) {
    return { candidate: exe, error: String(error.code ?? error.message).slice(0, 200) };
  }
}

/** --python > X_LIT_PYTHON > <repo>/.venv > python / python3 on PATH. First one with PyMuPDF wins. */
function findPython(explicit) {
  const venv = WIN ? join(ROOT, ".venv", "Scripts", "python.exe") : join(ROOT, ".venv", "bin", "python");
  const candidates = explicit
    ? [explicit]
    : [process.env.X_LIT_PYTHON, existsSync(venv) ? venv : undefined, ...(WIN ? ["python", "python3"] : ["python3", "python"])].filter(Boolean);
  const tried = [];
  for (const c of [...new Set(candidates)]) {
    const r = probePython(c);
    tried.push(r);
    if (r.pymupdf && r.ok_version) return { chosen: r, tried, source: c === explicit ? "--python" : c === process.env.X_LIT_PYTHON ? "X_LIT_PYTHON" : c === venv ? "repo .venv" : "PATH" };
  }
  return { chosen: undefined, tried };
}

function countPdfs(dir, limit = 100_000) {
  let n = 0;
  const stack = [dir];
  while (stack.length && n < limit) {
    let entries;
    try {
      entries = readdirSync(stack.pop(), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = join(e.parentPath ?? e.path, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile() && e.name.toLowerCase().endsWith(".pdf")) n++;
    }
  }
  return n;
}

/**
 * Starts the built server once and runs tool calls.
 * Every call is checked against the result contract of 0.3.0: one JSON object, identical in the
 * text block and in `structuredContent`, an object `outputSchema` on every tool.
 * `env` adds settings of the optional feature; `expectedTools` is the tool list the server must offer.
 */
async function smoke({ pdfRoot, cacheDir, python, timeoutMs, calls, env: extraEnv = {}, expectedTools = EXPECTED_TOOLS }) {
  const env = { ...baseEnvironment(), ...extraEnv, X_LIT_PDF_ROOT: pdfRoot, X_LIT_PYTHON: python };
  if (cacheDir) env.X_LIT_CACHE_DIR = cacheDir;
  else delete env.X_LIT_CACHE_DIR;
  const child = spawn(process.execPath, [SERVER], { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr = (stderr + d).slice(-4000)));
  const pending = new Map();
  let buf = "";
  let nonProtocol = 0;
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        nonProtocol += 1; // stdout is the protocol channel: anything else is a defect
        continue;
      }
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });
  const exited = new Promise((r) => child.on("exit", (code) => r(code)));
  let nextId = 1;
  const request = (method, params, ms = 30_000) =>
    Promise.race([
      new Promise((r) => {
        const id = nextId++;
        pending.set(id, r);
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      }),
      exited.then((code) => ({ error: { message: `server exited with code ${code}` } })),
      new Promise((r) => setTimeout(() => r({ error: { message: `timeout after ${ms / 1000}s` } }), ms)),
    ]);
  const result = { ok: false, steps: [] };
  try {
    const init = await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x-literature-doctor", version: "1" } });
    if (init.error) throw new Error(`initialize: ${init.error.message}`);
    result.server = init.result.serverInfo;
    result.protocol_version = init.result.protocolVersion;
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    const tools = await request("tools/list", {});
    if (tools.error) throw new Error(`tools/list: ${tools.error.message}`);
    result.tools = tools.result.tools.map((t) => t.name).sort();
    if (JSON.stringify(result.tools) !== JSON.stringify(expectedTools)) throw new Error(`unexpected tool list: ${result.tools.join(", ")}`);
    result.annotations = Object.fromEntries(tools.result.tools.map((t) => [t.name, t.annotations ?? null]));
    const withoutSchema = tools.result.tools.filter((t) => t.outputSchema?.type !== "object").map((t) => t.name);
    if (withoutSchema.length > 0) throw new Error(`tools without an object outputSchema (server older than 0.3.0 or not rebuilt): ${withoutSchema.join(", ")}`);
    result.output_schema = true;
    for (const [name, argsOf, check, options = {}] of calls) {
      const args = typeof argsOf === "function" ? argsOf() : argsOf; // may depend on an id learned in an earlier call
      const res = await request("tools/call", { name, arguments: args }, timeoutMs);
      if (res.error) throw new Error(`${name}: ${res.error.message}`);
      const text = res.result.content.find((b) => b.type === "text")?.text ?? "";
      if (options.error !== undefined) {
        // a call that must be refused: an error result with that code and nothing else
        if (!res.result.isError) throw new Error(`${name}: expected the error ${options.error}, got a result`);
        let refused;
        try {
          refused = JSON.parse(text);
        } catch {
          refused = null;
        }
        if (refused?.error !== options.error || res.result.structuredContent !== undefined) throw new Error(`${name}: expected the error ${options.error}, got ${text.slice(0, 300)}`);
        result.steps.push({ tool: name, refused_with: options.error });
        continue;
      }
      if (res.result.isError) throw new Error(`${name}: ${text.slice(0, 300)}`);
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error(`${name}: the text block is not one JSON object (got ${JSON.stringify(text.slice(0, 60))})`);
      }
      const structured = res.result.structuredContent;
      if (structured === undefined) throw new Error(`${name}: no structuredContent (needs MCP protocol 2025-06-18 or later)`);
      if (JSON.stringify(parsed) !== JSON.stringify(structured)) throw new Error(`${name}: text block and structuredContent differ`);
      result.structured_content = true;
      result.steps.push({ tool: name, ...check(structured, res.result) });
    }
    // every answer arrived: whatever is left on stdout was not a protocol message
    await new Promise((r) => setTimeout(r, 150));
    nonProtocol += buf.trim() ? 1 : 0;
    if (nonProtocol > 0) throw new Error(`the server wrote ${nonProtocol} line(s) to stdout that are not protocol messages (stdout must carry MCP messages only)`);
    result.stdout_protocol_only = true;
    // what the server said about the optional settings (nothing, when they are all valid)
    result.setting_warnings = stderr.split(/\r?\n/).filter((line) => line.includes("optional features:"));
    result.ok = true;
  } catch (error) {
    result.error = error.message;
    result.stderr_tail = stderr.trim().split(/\r?\n/).slice(-5).join("\n");
  } finally {
    child.stdin.end();
    setTimeout(() => child.kill(), 1000).unref();
    await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))]);
  }
  return result;
}

const listCheck = (json) => ({
  papers_returned: json.papers.length,
  library: json.scope?.library ?? null,
  sample: json.papers.slice(0, 3).map((p) => ({ paper_id: p.paper_id, file_name: p.file_name, parse_status: p.parse_status })),
});

/** The read → structure → search → render round trip on the throw-away self-test PDF, in one server session. */
function selfTestCalls() {
  const state = {};
  return [
    [
      "list_papers",
      {},
      (json) => {
        const out = listCheck(json);
        state.paperId = out.sample[0]?.paper_id;
        state.textHash = null;
        if (out.papers_returned !== 1 || out.sample[0].parse_status !== "ok") throw new Error(`list_papers: expected 1 parsed paper, got ${JSON.stringify(out)}`);
        return out;
      },
    ],
    [
      "get_paper_structure",
      () => ({ paper_id: state.paperId }),
      (json) => {
        if (json.page_count !== 1 || !Array.isArray(json.outline) || typeof json.source_version?.text_sha256_16 !== "string") throw new Error(`get_paper_structure: unexpected result ${JSON.stringify(json).slice(0, 200)}`);
        return { page_count: json.page_count, outline_entries: json.outline.length, source_version: json.source_version };
      },
    ],
    [
      "read_paper_pages",
      () => ({ paper_id: state.paperId, start_page: 1 }),
      (json) => {
        const text = json.pages?.[0]?.text ?? "";
        if (!text.includes("self-test page")) throw new Error("read_paper_pages: marker text not found");
        if (json.complete !== true || json.next !== null) throw new Error(`read_paper_pages: expected a complete single page, got ${JSON.stringify({ complete: json.complete, next: json.next })}`);
        state.textHash = json.pages[0].text_sha256_16;
        return { text_ok: true, chars: text.length, page_numbering: json.page_numbering, text_sha256_16: state.textHash };
      },
    ],
    [
      "search_papers",
      { query: "self-test" },
      (json) => {
        const hit = json.hits?.[0];
        if (json.status !== "ok" || !hit || hit.reread?.paper_id !== state.paperId) throw new Error(`search_papers: expected one hit in the self-test paper, got ${JSON.stringify(json).slice(0, 200)}`);
        return { status: json.status, hits: json.total_hit_pages, first_hit_page: hit.page, mode: json.mode };
      },
    ],
    [
      "get_paper_references",
      () => ({ paper_id: state.paperId }),
      (json) => {
        if (json.status !== "found" || json.total !== 1) throw new Error(`get_paper_references: expected 1 reference, got ${JSON.stringify(json).slice(0, 200)}`);
        return { status: json.status, references: json.total };
      },
    ],
    [
      "render_paper_page",
      () => ({ paper_id: state.paperId, page: 1, scale: 1 }),
      (json, raw) => {
        const image = raw.content.find((b) => b.type === "image");
        if (!image || image.mimeType !== "image/png") throw new Error("render_paper_page: no PNG image block");
        if (json.source_sha256?.length !== 64) throw new Error("render_paper_page: source_sha256 missing");
        return { image: image.mimeType, width: json.width, height: json.height };
      },
    ],
    [
      "refresh_index",
      {},
      (json) => {
        if (json.unique_papers !== 1 || json.cache?.write_errors !== 0) throw new Error(`refresh_index: ${JSON.stringify(json).slice(0, 200)}`);
        return { status: json.status, unique_papers: json.unique_papers, parsed_now: json.parsed_now, cache: json.cache };
      },
    ],
    [
      "read_paper_pages",
      () => ({ paper_id: state.paperId, start_page: 1 }),
      (json) => {
        // second session: the page text comes from the cache file and must be byte-identical
        if (json.pages?.[0]?.text_sha256_16 !== state.textHash) throw new Error("read_paper_pages (second session): cached page text differs from the first session");
        return { from_cache: true, text_sha256_16: state.textHash };
      },
    ],
  ];
}

const SELF_TEST_PDF = "import sys, pymupdf\ndoc = pymupdf.open()\npage = doc.new_page()\npage.insert_text((72, 100), 'X Literature MCP self-test page', fontsize=14)\npage.insert_text((72, 130), 'References', fontsize=12)\npage.insert_text((72, 150), '[1] A. Author. A synthetic reference. Journal of Tests, 2024, 1(1): 1-2.', fontsize=9)\ndoc.save(sys.argv[1])";

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const report = { ok: true, repo: ROOT, checks: {} };
  const fail = (key, detail) => {
    report.ok = false;
    report.checks[key] = { ok: false, ...detail };
  };

  const major = Number(process.versions.node.split(".")[0]);
  if (major >= 20) report.checks.node = { ok: true, version: process.versions.node, executable: process.execPath };
  else fail("node", { version: process.versions.node, fix: "Install Node.js 20 or newer" });

  if (existsSync(SERVER)) report.checks.build = { ok: true, server_js: SERVER };
  else fail("build", { server_js: SERVER, fix: "Run `npm ci` and `npm run build` in the repository folder" });

  const py = findPython(opts.python);
  if (py.chosen) report.checks.python = { ok: true, executable: py.chosen.executable, version: py.chosen.python, pymupdf: py.chosen.pymupdf, found_via: py.source };
  else
    fail("python", {
      tried: py.tried,
      fix: "Create a virtual environment in the repository and install PyMuPDF (see README, step 4), or pass --python / set X_LIT_PYTHON",
    });

  if (opts.pdfRoot !== undefined) {
    const root = opts.pdfRoot;
    if (!isAbsolute(root)) fail("pdf_root", { path: root, fix: "Use an absolute path" });
    else if (!existsSync(root) || !statSync(root).isDirectory()) fail("pdf_root", { path: root, fix: "Folder does not exist" });
    else report.checks.pdf_root = { ok: true, path: resolve(root), pdf_files: countPdfs(root) };
  }
  if (opts.cacheDir !== undefined) {
    const c = opts.cacheDir;
    const inside = opts.pdfRoot !== undefined && isAbsolute(opts.pdfRoot) && isAbsolute(c) && isInside(opts.pdfRoot, c);
    if (!isAbsolute(c)) fail("cache_dir", { path: c, fix: "Use an absolute path" });
    else if (inside) fail("cache_dir", { path: c, fix: "The cache folder must not be inside the PDF folder" });
    else report.checks.cache_dir = { ok: true, path: resolve(c) };
  }

  const ready = report.checks.node?.ok && report.checks.build?.ok && report.checks.python?.ok;

  if (opts.downloadDir !== undefined) {
    const d = opts.downloadDir;
    const cacheOk = report.checks.cache_dir?.ok === true ? report.checks.cache_dir.path : undefined;
    if (!isAbsolute(d)) fail("download_dir", { path: d, fix: "Use an absolute path" });
    else if (cacheOk !== undefined && (isInside(cacheOk, d) || isInside(d, cacheOk))) fail("download_dir", { path: d, fix: "The download folder and the cache folder must not contain each other" });
    else {
      const pdfOk = report.checks.pdf_root?.ok === true ? report.checks.pdf_root.path : undefined;
      const insideLibrary = pdfOk !== undefined && isInside(pdfOk, d);
      report.checks.download_dir = {
        ok: true,
        path: resolve(d),
        exists: existsSync(d),
        // said by the server itself for the folder it is given: inside the PDF folder a downloaded paper is indexed, elsewhere it is not
        ...(insideLibrary ? { inside_pdf_root: true, effect: "downloaded papers become part of the library (indexed when saved)" } : { effect: "downloaded papers are saved outside the library: move a file into the PDF folder and call refresh_index to read it" }),
      };
    }
  }

  // ---- the optional public-discovery tools: which tools the server offers, without asking any public API
  if (opts.withDiscovery) {
    if (!ready) fail("discovery", { skipped: "fix the failed checks above first" });
    else {
      const work = mkdtempSync(join(tmpdir(), "x-lit-doctor-"));
      try {
        const downloadDir = report.checks.download_dir?.ok ? report.checks.download_dir.path : undefined;
        const expected = [...EXPECTED_TOOLS, ...OPTIONAL_LOOKUP_TOOLS, ...(downloadDir ? [OPTIONAL_DOWNLOAD_TOOL] : [])].sort();
        // the only calls have invalid arguments and are refused by the server itself: nothing leaves the machine
        const calls = [
          ["discover_public_papers", {}, null, { error: "invalid_arguments" }],
          ["resolve_public_paper", { id: "not an id" }, null, { error: "invalid_arguments" }],
          ...(downloadDir ? [[OPTIONAL_DOWNLOAD_TOOL, { id: "not an id" }, null, { error: "invalid_arguments" }]] : []),
        ];
        const r = await smoke({
          pdfRoot: join(work, "pdfs"),
          cacheDir: join(work, "cache"),
          python: py.chosen.executable,
          timeoutMs: opts.timeout * 1000,
          env: { X_LIT_DISCOVERY: PROVIDERS, ...(downloadDir ? { X_LIT_OA_DOWNLOAD_DIR: downloadDir } : {}) },
          expectedTools: expected,
          calls,
        });
        const asDocumented = (name, kind) => JSON.stringify(r.annotations[name]) === JSON.stringify(OPTIONAL_ANNOTATIONS[kind]);
        if (!r.ok) fail("discovery", r);
        else if (r.setting_warnings.length > 0) fail("discovery", { error: "the server did not accept the settings", warnings: r.setting_warnings });
        else if (!OPTIONAL_LOOKUP_TOOLS.every((name) => asDocumented(name, "lookup")) || (downloadDir !== undefined && !asDocumented(OPTIONAL_DOWNLOAD_TOOL, "download")))
          fail("discovery", { error: "the annotations of the optional tools differ from the documented ones", annotations: r.annotations });
        else
          report.checks.discovery = {
            ok: true,
            server: r.server,
            providers: PROVIDERS.split(","),
            optional_tools: r.tools.filter((tool) => !EXPECTED_TOOLS.includes(tool)),
            download_dir: downloadDir ?? null,
            annotations: "as documented (lookups: read-only, open world; download: writes one file, open world)",
            calls_refused_locally: r.steps.map((step) => `${step.tool} (${step.refused_with})`),
            requests_to_public_apis: 0,
            stdout_protocol_only: r.stdout_protocol_only,
          };
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    }
  }

  if (opts.selfTest) {
    if (!ready) fail("self_test", { skipped: "fix the failed checks above first" });
    else {
      const work = mkdtempSync(join(tmpdir(), "x-lit-doctor-"));
      try {
        const pdfDir = join(work, "pdfs");
        mkdirSync(pdfDir);
        execFileSync(py.chosen.executable, ["-I", "-c", SELF_TEST_PDF, join(pdfDir, "self-test.pdf")], { windowsHide: true });
        const session = { pdfRoot: pdfDir, cacheDir: join(work, "cache"), python: py.chosen.executable, timeoutMs: opts.timeout * 1000 };
        const calls = selfTestCalls();
        // first session: everything from a cold cache; second session: the cache file is reused
        const r = await smoke({ ...session, calls: calls.slice(0, 7) });
        if (r.ok) {
          const r2 = await smoke({ ...session, calls: calls.slice(7) });
          r.steps.push(...r2.steps);
          if (!r2.ok) Object.assign(r, { ok: false, error: r2.error, stderr_tail: r2.stderr_tail });
        }
        if (r.ok) report.checks.self_test = { ok: true, server: r.server, protocol_version: r.protocol_version, tools: r.tools, output_schema: r.output_schema, structured_content: r.structured_content, stdout_protocol_only: r.stdout_protocol_only, setting_warnings: r.setting_warnings, steps: r.steps };
        else fail("self_test", r);
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    }
  }

  if (opts.pdfRoot !== undefined && report.checks.pdf_root?.ok) {
    if (!ready) fail("pdf_root_smoke", { skipped: "fix the failed checks above first" });
    else {
      const r = await smoke({
        pdfRoot: resolve(opts.pdfRoot),
        cacheDir: opts.cacheDir ? resolve(opts.cacheDir) : undefined,
        python: py.chosen.executable,
        timeoutMs: opts.timeout * 1000,
        calls: [["list_papers", { limit: 5 }, listCheck]],
      });
      if (r.ok) report.checks.pdf_root_smoke = { ok: true, tools: r.tools, stdout_protocol_only: r.stdout_protocol_only, setting_warnings: r.setting_warnings, steps: r.steps };
      else fail("pdf_root_smoke", r);
    }
  }

  if (report.checks.build?.ok && report.checks.python?.ok) {
    report.register = {
      // GUI hosts (Cursor, VS Code, Claude Desktop) may not inherit a shell PATH: use node_executable as command there if "node" is not found.
      node_executable: process.execPath,
      command: "node",
      args: [SERVER],
      env: {
        ...(report.checks.pdf_root?.ok ? { X_LIT_PDF_ROOT: report.checks.pdf_root.path } : { X_LIT_PDF_ROOT: "<absolute path of your PDF folder>" }),
        X_LIT_PYTHON: py.chosen.executable,
        ...(report.checks.cache_dir?.ok ? { X_LIT_CACHE_DIR: report.checks.cache_dir.path } : {}),
        // the optional public-discovery tools, only when they were asked for
        ...(report.checks.discovery?.ok ? { X_LIT_DISCOVERY: PROVIDERS } : {}),
        ...(report.checks.download_dir?.ok ? { X_LIT_OA_DOWNLOAD_DIR: report.checks.download_dir.path } : {}),
      },
    };
  }

  if (opts.json) process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  else {
    for (const [key, value] of Object.entries(report.checks)) {
      const { ok, ...rest } = value;
      process.stdout.write(`${ok ? "OK  " : "FAIL"} ${key}: ${JSON.stringify(rest)}\n`);
    }
    if (report.register) process.stdout.write(`\nValues for the MCP client configuration:\n${JSON.stringify(report.register, null, 2)}\n`);
    process.stdout.write(`\n${report.ok ? "RESULT: OK" : "RESULT: FAILED"}\n`);
  }
  process.exit(report.ok ? 0 : 1);
}

main().catch((error) => {
  process.stderr.write(`doctor: ${error.stack ?? error}\n`);
  process.exit(1);
});
