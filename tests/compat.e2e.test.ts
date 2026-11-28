/**
 * The contract of the seven local tools is frozen. fixtures/tools-v0.3.0.json holds what the 0.3.0
 * build published on the wire — name, title, description, input schema, output schema and annotations
 * of every tool, taken from a 0.3.0 server's tools/list. A 0.4.0 server must answer with exactly that,
 * whether the optional features are switched off or on, so that a client, a prompt or an approval
 * setting written for 0.3.0 keeps working unchanged.
 *
 * When a tool's contract changes on purpose, record it here: bump the version, regenerate the file
 * from the previous release (initialize + tools/list of its dist/server.js) and say so in the
 * changelog. Do not edit the file by hand to make this test pass.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { makeWork, removeWork, TOOLS, type Work, Wire } from "./helpers/wire.js";

interface PublishedTool {
  name: string;
  [key: string]: unknown;
}

const PUBLISHED = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "tools-v0.3.0.json"), "utf8")) as { server: { name: string; version: string }; tools: PublishedTool[] };

describe("the seven local tools are published exactly as in the previous release", () => {
  let work: Work;
  let off: Wire;
  let on: Wire;

  beforeAll(async () => {
    work = makeWork("x-lit-compat-", [], {});
    off = await Wire.start(work.env);
    // discovery switched on for all three providers; no optional tool is called, so nothing is asked
    on = await Wire.start({ ...work.env, X_LIT_DISCOVERY: "all" });
  }, 90_000);
  afterAll(async () => {
    await off?.close();
    await on?.close();
    removeWork(work);
  });

  it("the fixture itself is the seven tools of 0.3.0", () => {
    expect(PUBLISHED.server).toEqual({ name: "x-literature", version: "0.3.0" });
    expect(PUBLISHED.tools.map((tool) => tool.name).sort()).toEqual(TOOLS);
  });

  it.each([
    ["switched off", () => off],
    ["switched on", () => on],
  ])("with the optional features %s: names, descriptions, schemas and annotations are identical", async (_label, wireOf) => {
    const reply = await wireOf().request("tools/list", {});
    const tools = ((reply.result as { tools?: PublishedTool[] }) ?? {}).tools ?? [];
    expect(tools.filter((tool) => TOOLS.includes(tool.name))).toEqual(PUBLISHED.tools);
  });

  it("with the optional features switched on, only the optional tools are added", async () => {
    const reply = await on.request("tools/list", {});
    const tools = ((reply.result as { tools?: PublishedTool[] }) ?? {}).tools ?? [];
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      ...TOOLS,
      "count_public_papers",
      "discover_public_papers",
      "resolve_public_paper",
      "trace_public_citations",
    ].sort());
    // the server says so itself, in its instructions
    expect(on.initializeResult.instructions).toContain("Public discovery is ENABLED (openalex, crossref, arxiv)");
    expect(off.initializeResult.instructions).not.toContain("Public discovery is ENABLED");
  });
});
