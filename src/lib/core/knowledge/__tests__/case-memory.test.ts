import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentScadResponse } from "@/lib/core/contracts";
import { runOperation } from "@/lib/core/run-operation";

/** A response whose result is present: every test below asserts on it. */
type Executed<T> = Omit<AgentScadResponse<T>, "result"> & { result: T };

/**
 * Phase 7: case.apply, case.toSkill and the workspace design-memory store.
 *
 * Every test runs against a temporary knowledge root and a temporary workspace,
 * so nothing touches the engine corpus, the development database or a browser.
 */

const temporary: string[] = [];

async function makeWorkspace(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-memory-"));
  temporary.push(directory);
  return directory;
}

/** Minimal corpus: one SCAD example and one markdown pattern. */
async function makeCorpus(): Promise<string> {
  const root = await makeWorkspace();
  for (const directory of ["examples", "patterns", "failures"]) {
    await fs.mkdir(path.join(root, "cad_knowledge", directory), { recursive: true });
  }
  await fs.writeFile(
    path.join(root, "cad_knowledge", "examples", "pipe_clamp.scad"),
    [
      "// Example: pipe clamp",
      "diameter = 25; // mm",
      "thickness = 4; // mm",
      "module clamp() { difference() { cube([10, 10, 10]); cylinder(h = 12, d = diameter); } }",
      "clamp();",
      "",
    ].join("\n"),
    "utf8",
  );
  await fs.writeFile(
    path.join(root, "cad_knowledge", "patterns", "hole_patterns.md"),
    ["# Hole patterns", "", "Use a bolt circle for flanges.", ""].join("\n"),
    "utf8",
  );
  return root;
}

const corpus = await makeCorpus();

function run<T = unknown>(operation: string, input: unknown, workspace: string): Promise<Executed<T>> {
  return runOperation<T>(operation, input, {
    workspace,
    env: { AGENTSCAD_KNOWLEDGE_ROOT: corpus },
  }) as Promise<Executed<T>>;
}

afterAll(async () => {
  await Promise.all(temporary.map((directory) => fs.rm(directory, { recursive: true, force: true })));
});

describe("case.apply", () => {
  test("builds a deterministic brief with the case parameters and writes nothing", async () => {
    const workspace = await makeWorkspace();
    const response = await run<{ brief: string; parameters: Array<{ key: string; value: unknown }>; untrusted: true; outputPath?: string; recorded?: unknown }>(
      "case.apply",
      { id: "pipe_clamp", request: "a 30 mm pipe clamp" },
      workspace,
    );

    expect(response.errors).toEqual([]);
    expect(response.result.untrusted).toBe(true);
    expect(response.result.brief).toContain("a 30 mm pipe clamp");
    expect(response.result.brief).toContain("pipe_clamp");
    expect(response.result.parameters.map((field) => field.key)).toContain("diameter");
    expect(response.result.outputPath).toBeUndefined();
    expect(response.result.recorded).toBeUndefined();
    expect(await fs.readdir(workspace)).toEqual([]);
  });

  test("writes the brief when asked and refuses to replace it", async () => {
    const workspace = await makeWorkspace();
    const first = await run<{ outputPath?: string }>("case.apply", { id: "pipe_clamp", outputPath: "brief.txt" }, workspace);
    expect(first.errors).toEqual([]);
    expect(first.result.outputPath).toBe("brief.txt");
    expect(await fs.readFile(path.join(workspace, "brief.txt"), "utf8")).toContain("Reference case");

    const second = await run("case.apply", { id: "pipe_clamp", outputPath: "brief.txt" }, workspace);
    expect(second.errors[0]?.code).toBe("CONFLICT");

    const third = await run("case.apply", { id: "pipe_clamp", outputPath: "brief.txt", overwrite: true }, workspace);
    expect(third.errors).toEqual([]);
  });

  test("records into design memory only when asked", async () => {
    const workspace = await makeWorkspace();
    await run("case.apply", { id: "pipe_clamp", request: "clamp" }, workspace);
    expect((await run<{ designMemory: { total: number } }>("memory.list", {}, workspace)).result.designMemory.total).toBe(0);

    const recorded = await run<{ recorded?: { total: number } }>(
      "case.apply",
      { id: "pipe_clamp", request: "clamp", record: true },
      workspace,
    );
    expect(recorded.result.recorded?.total).toBe(1);
    expect((await run<{ designMemory: { total: number } }>("memory.list", {}, workspace)).result.designMemory.total).toBe(1);
  });

  test("rejects a path-like id and an unknown id", async () => {
    const workspace = await makeWorkspace();
    const traversal = await run("case.apply", { id: "../secrets" }, workspace);
    expect(traversal.errors[0]?.code).toBe("INVALID_INPUT");

    const unknown = await run("case.apply", { id: "not_a_case" }, workspace);
    expect(unknown.errors[0]?.code).toBe("INVALID_INPUT");
  });

  test("a markdown case yields guidance and no parameters", async () => {
    const workspace = await makeWorkspace();
    const response = await run<{ parameters: unknown[]; brief: string; kind: string }>(
      "case.apply",
      { id: "hole_patterns" },
      workspace,
    );
    expect(response.errors).toEqual([]);
    expect(response.result.kind).toBe("pattern");
    expect(response.result.parameters).toEqual([]);
    expect(response.result.brief).toContain("bolt circle");
  });
});

describe("case.toSkill", () => {
  test("writes SKILL.md into the workspace and records the skill", async () => {
    const workspace = await makeWorkspace();
    const response = await run<{ name: string; skillPath: string; markdown: string; recorded: boolean; skill: { template: string; fields: Array<{ key: string }> } }>(
      "case.toSkill",
      { id: "pipe_clamp" },
      workspace,
    );

    expect(response.errors).toEqual([]);
    expect(response.result.name).toBe("cad-pipe-clamp");
    expect(response.result.skillPath).toBe(".agentscad/case-skills/cad-pipe-clamp/SKILL.md");
    expect(response.result.recorded).toBe(true);
    expect(response.result.skill.template).toContain("{{diameter}}");
    expect(response.result.markdown).toContain("name: case-pipe_clamp");

    const written = await fs.readFile(path.join(workspace, response.result.skillPath), "utf8");
    expect(written).toBe(response.result.markdown);

    const listed = await run<{ caseSkills: { total: number } }>("memory.list", {}, workspace);
    expect(listed.result.caseSkills.total).toBe(1);
  });

  test("never writes into the engine skills directory and refuses to overwrite", async () => {
    const workspace = await makeWorkspace();
    await run("case.toSkill", { id: "pipe_clamp" }, workspace);
    const again = await run("case.toSkill", { id: "pipe_clamp" }, workspace);
    expect(again.errors[0]?.code).toBe("CONFLICT");

    const forced = await run("case.toSkill", { id: "pipe_clamp", overwrite: true, record: false }, workspace);
    expect(forced.errors).toEqual([]);
    expect((await run<{ caseSkills: { total: number } }>("memory.list", {}, workspace)).result.caseSkills.total).toBe(1);
  });

  test("rejects an unusable skill name and an unknown case", async () => {
    const workspace = await makeWorkspace();
    expect((await run("case.toSkill", { id: "pipe_clamp", name: "Bad Name" }, workspace)).errors[0]?.code).toBe("INVALID_INPUT");
    expect((await run("case.toSkill", { id: "nope" }, workspace)).errors[0]?.code).toBe("INVALID_INPUT");
  });
});

describe("design memory import and export", () => {
  test("exports a bundle that a browser can read and imports it into a fresh workspace", async () => {
    const source = await makeWorkspace();
    await run("case.apply", { id: "pipe_clamp", request: "clamp", record: true }, source);
    await run("case.toSkill", { id: "pipe_clamp" }, source);

    const exported = await run<{ path: string; designMemoryEntries: number; caseSkills: number; browserKeys: string[] }>(
      "memory.export",
      {},
      source,
    );
    expect(exported.errors).toEqual([]);
    expect(exported.result.designMemoryEntries).toBe(1);
    expect(exported.result.caseSkills).toBe(1);

    const bundle = JSON.parse(await fs.readFile(path.join(source, exported.result.path), "utf8"));
    expect(bundle.kind).toBe("agentscad.memory-bundle");
    expect(bundle.browser["agentscad.rebuild-memory.v1"]).toHaveLength(1);
    expect(bundle.browser["agentscad.case-skills.v1"][0].template).toContain("{{diameter}}");

    const target = await makeWorkspace();
    await fs.mkdir(path.join(target, "incoming"), { recursive: true });
    await fs.writeFile(path.join(target, "incoming", "bundle.json"), JSON.stringify(bundle), "utf8");

    const imported = await run<{ source: string; mode: string; designMemory: { total: number }; caseSkills: { total: number } }>(
      "memory.import",
      { path: "incoming/bundle.json" },
      target,
    );
    expect(imported.errors).toEqual([]);
    expect(imported.result.source).toBe("agentscad-bundle");
    expect(imported.result.designMemory.total).toBe(1);
    expect(imported.result.caseSkills.total).toBe(1);
  });

  test("imports a raw browser snapshot and reports unusable rows", async () => {
    const workspace = await makeWorkspace();
    await fs.writeFile(
      path.join(workspace, "browser.json"),
      JSON.stringify({
        "agentscad.rebuild-memory.v1": [
          { name: "bracket", example: "width=40" },
          { name: 42, example: "broken" },
        ],
        "agentscad.case-skills.v1": [
          { id: "s1", source: "job-1", name: "Bracket", template: "width={{width}}", fields: [{ key: "width", value: 40, unit: "mm" }] },
        ],
      }),
      "utf8",
    );

    const response = await run<{ source: string; designMemory: { total: number }; caseSkills: { total: number }; rejected: string[] }>(
      "memory.import",
      { path: "browser.json" },
      workspace,
    );
    expect(response.errors).toEqual([]);
    expect(response.result.source).toBe("browser-snapshot");
    expect(response.result.designMemory.total).toBe(1);
    expect(response.result.caseSkills.total).toBe(1);
    expect(response.result.rejected).toHaveLength(1);
    expect(response.warnings.length).toBeGreaterThan(0);
  });

  test("replace needs an explicit overwrite, and a broken document is invalid input", async () => {
    const workspace = await makeWorkspace();
    await fs.writeFile(path.join(workspace, "rows.json"), JSON.stringify([{ name: "a", example: "b" }]), "utf8");

    const refused = await run("memory.import", { path: "rows.json", mode: "replace" }, workspace);
    expect(refused.errors[0]?.code).toBe("CONFLICT");

    const replaced = await run<{ mode: string }>("memory.import", { path: "rows.json", mode: "replace", overwrite: true }, workspace);
    expect(replaced.errors).toEqual([]);
    expect(replaced.result.mode).toBe("replace");

    await fs.writeFile(path.join(workspace, "broken.json"), "{not json", "utf8");
    expect((await run("memory.import", { path: "broken.json" }, workspace)).errors[0]?.code).toBe("INVALID_INPUT");

    await fs.writeFile(path.join(workspace, "unknown.json"), JSON.stringify({ hello: "world" }), "utf8");
    expect((await run("memory.import", { path: "unknown.json" }, workspace)).errors[0]?.code).toBe("INVALID_INPUT");

    expect((await run("memory.import", { path: "missing.json" }, workspace)).errors[0]?.code).toBe("IO_ERROR");
  });

  test("export refuses to replace an existing bundle", async () => {
    const workspace = await makeWorkspace();
    expect((await run("memory.export", {}, workspace)).errors).toEqual([]);
    expect((await run("memory.export", {}, workspace)).errors[0]?.code).toBe("CONFLICT");
    expect((await run("memory.export", { overwrite: true }, workspace)).errors).toEqual([]);
  });

  test("a path outside the workspace is refused", async () => {
    const workspace = await makeWorkspace();
    const response = await run("memory.import", { path: "../escape.json" }, workspace);
    expect(response.errors[0]?.code).toBe("PATH_OUTSIDE_WORKSPACE");
  });
});
