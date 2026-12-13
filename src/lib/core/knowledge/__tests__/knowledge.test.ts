import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import {
  AgentScadError,
  parseOperationInput,
  type OperationContext,
} from "@/lib/core/contracts";
import type { OperationOutcome } from "@/lib/core/handler";
import type { CaseGetResult, CaseSearchResult, SkillGetResult, SkillListResult } from "@/lib/core/knowledge";

type KnowledgeModule = typeof import("@/lib/core/knowledge");

/**
 * The handlers are loaded lazily so the module-cache probe below observes what
 * this layer adds to the process, not what a static import already added.
 */
let knowledgePromise: Promise<KnowledgeModule> | null = null;

function loadKnowledge(): Promise<KnowledgeModule> {
  knowledgePromise ??= import("@/lib/core/knowledge");
  return knowledgePromise;
}

/** Same value as KNOWLEDGE_ROOT_ENV; kept literal so this file imports nothing eagerly. */
const KNOWLEDGE_ROOT_ENV = "AGENTSCAD_KNOWLEDGE_ROOT";

/**
 * The engine installation root: the directory this checkout installs from,
 * which holds `skills/` and `cad_knowledge/`. The knowledge handlers resolve
 * the corpus against this root, never against the caller's workspace.
 */
const ENGINE_ROOT = path.resolve(import.meta.dir, "..", "..", "..", "..", "..");

/**
 * Handlers ignore `workspace` when the corpus is an engine asset, but every
 * operation context still needs a real directory.
 */
const ctx: OperationContext = { workspace: ENGINE_ROOT };

/** The contract cap for a returned document body. */
const MAX_TEXT_BYTES = 64 * 1024;

const originalKnowledgeRoot = process.env[KNOWLEDGE_ROOT_ENV];

const temporaryDirectories: string[] = [];

async function makeDirectory(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-knowledge-"));
  temporaryDirectories.push(directory);
  return directory;
}

/** Minimal case corpus so the case operations can run against a temp root. */
async function makeCorpus(root: string): Promise<void> {
  for (const directory of ["examples", "patterns", "failures"]) {
    await fs.mkdir(path.join(root, "cad_knowledge", directory), { recursive: true });
  }
}

/**
 * A caller-inherited AGENTSCAD_KNOWLEDGE_ROOT would silently replace the engine
 * corpus, because resolveKnowledgeRoot falls back to the process environment
 * whenever the operation context carries no override. Remove it so the
 * "engine installation" tests always read the real installation.
 */
beforeAll(() => {
  delete process.env[KNOWLEDGE_ROOT_ENV];
});

afterAll(async () => {
  if (originalKnowledgeRoot === undefined) {
    delete process.env[KNOWLEDGE_ROOT_ENV];
  } else {
    process.env[KNOWLEDGE_ROOT_ENV] = originalKnowledgeRoot;
  }
  await Promise.all(
    temporaryDirectories.map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

function unwrap<T>(outcome: OperationOutcome<T>): T {
  return outcome.result as T;
}

/** A context that relocates the corpus, the way a packaged install or a test does. */
function corpusContext(corpusRoot: string, workspace: string = corpusRoot): OperationContext {
  return { workspace, env: { [KNOWLEDGE_ROOT_ENV]: corpusRoot } };
}

async function skillList(context: OperationContext = ctx): Promise<OperationOutcome<SkillListResult>> {
  const knowledge = await loadKnowledge();
  return knowledge.skillListHandler(parseOperationInput("skill.list", {}), context);
}

async function skillGet(
  name: string,
  context: OperationContext = ctx,
): Promise<OperationOutcome<SkillGetResult>> {
  const knowledge = await loadKnowledge();
  return knowledge.skillGetHandler(parseOperationInput("skill.get", { name }), context);
}

async function caseSearch(
  query: string,
  limit?: number,
  context: OperationContext = ctx,
): Promise<OperationOutcome<CaseSearchResult>> {
  const knowledge = await loadKnowledge();
  return knowledge.caseSearchHandler(parseOperationInput("case.search", { query, limit }), context);
}

async function caseGet(
  id: string,
  context: OperationContext = ctx,
): Promise<OperationOutcome<CaseGetResult>> {
  const knowledge = await loadKnowledge();
  return knowledge.caseGetHandler(parseOperationInput("case.get", { id }), context);
}

/**
 * Assert that a handler rejected with the structured knowledge error the
 * contract requires, rather than a plain Error.
 */
async function expectKnowledgeInputError(run: () => Promise<unknown>): Promise<AgentScadError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(AgentScadError);
    const structured = error as AgentScadError;
    expect(structured.code).toBe("INVALID_INPUT");
    expect(structured.stage).toBe("knowledge");
    expect(structured.recoverable).toBe(true);
    expect((structured.suggestions ?? []).length).toBeGreaterThan(0);
    return structured;
  }
  throw new Error("Expected the operation to reject, but it resolved.");
}

/**
 * Assert that a handler rejected with CAPABILITY_UNAVAILABLE for a missing
 * engine asset, and that it produced no result at all.
 */
async function expectMissingAsset(
  run: () => Promise<unknown>,
  missing: string,
): Promise<AgentScadError> {
  let returned: unknown;
  let rejected: unknown;
  let resolved = false;
  try {
    returned = await run();
    resolved = true;
  } catch (error) {
    rejected = error;
  }

  expect(resolved).toBe(false);
  expect(returned).toBeUndefined();
  expect(rejected).toBeInstanceOf(AgentScadError);

  const structured = rejected as AgentScadError;
  expect(structured.code).toBe("CAPABILITY_UNAVAILABLE");
  expect(structured.stage).toBe("knowledge");
  expect(structured.recoverable).toBe(false);
  expect((structured.suggestions ?? []).length).toBeGreaterThan(0);
  const details = structured.details as { missing?: unknown; source?: unknown } | undefined;
  expect(details?.missing).toBe(missing);
  // The relocation came from the context environment, not the installation.
  expect(details?.source).toBe("env");
  return structured;
}

describe("knowledge operations", () => {
  test("importing the knowledge handlers loads no Prisma and no Next module", async () => {
    const require = createRequire(import.meta.url);
    const forbidden = () =>
      Object.keys(require.cache).filter(
        (key) => key.includes("prisma") || key.includes("next/"),
      );

    // Other suites in the same process may already hold such modules, so the
    // claim is about what this import adds, not about an absolute count.
    const before = forbidden();
    await loadKnowledge();
    expect(forbidden()).toEqual(before);
  });

  test("skill.list returns every manifest skill, sorted by name, without bodies", async () => {
    const manifest = JSON.parse(
      await fs.readFile(path.join(ENGINE_ROOT, "skills", "manifest.json"), "utf8"),
    ) as { skills: Array<{ name: string; path: string }> };

    const result = unwrap(await skillList());
    expect(result.total).toBe(manifest.skills.length);
    expect(result.skills).toHaveLength(manifest.skills.length);
    expect(result.knowledgeSource).toBe("engine");

    const names = result.skills.map((entry) => entry.name);
    expect(names).toEqual(manifest.skills.map((entry) => entry.name).sort());

    for (const entry of result.skills) {
      expect(Object.keys(entry).sort()).toEqual(["bytes", "description", "name", "path"]);
      expect(entry.path.startsWith("skills/")).toBe(true);
      expect(path.isAbsolute(entry.path)).toBe(false);
      expect(entry.bytes).toBeGreaterThan(0);
      expect(typeof entry.description).toBe("string");
      expect((entry.description ?? "").length).toBeGreaterThan(0);
    }
  });

  test("skill.get returns one known skill with derived instructions", async () => {
    const outcome = await skillGet("scad-generation");
    const result = unwrap(outcome);

    expect(outcome.evidence ?? []).toEqual([]);
    expect(outcome.status).toBeUndefined();
    expect(result.name).toBe("scad-generation");
    expect(result.path).toBe("skills/scad-generation/SKILL.md");
    expect(result.truncated).toBe(false);
    expect(result.bytes).toBe(Buffer.byteLength(result.text, "utf8"));
    expect(result.text.startsWith("---")).toBe(true);
    expect(result.instructions.length).toBeGreaterThan(0);
    expect(result.instructions.startsWith("---")).toBe(false);
    expect(result.knowledgeSource).toBe("engine");
    expect(
      result.assemblyContractGuidance === null || typeof result.assemblyContractGuidance === "string",
    ).toBe(true);
  });

  test("skill.get rejects an unknown skill name", async () => {
    const error = await expectKnowledgeInputError(() => skillGet("no-such-skill"));
    const available = (error.details as { available?: unknown } | undefined)?.available;
    expect(Array.isArray(available)).toBe(true);
    expect(available as string[]).toContain("scad-generation");
  });

  test("skill.get rejects traversal-style names", async () => {
    for (const name of ["../../package.json", "/etc/passwd", "..", "skills/manifest.json"]) {
      await expectKnowledgeInputError(() => skillGet(name));
    }
  });

  test("case.search ranks the expected case for a real query", async () => {
    const result = unwrap(await caseSearch("pipe clamp"));

    expect(result.total).toBeGreaterThan(0);
    expect(result.rows.length).toBeGreaterThan(0);
    expect(result.knowledgeSource).toBe("engine");
    const best = result.rows[0];
    expect(best.id).toBe("pipe_clamp");
    expect(best.kind).toBe("example");
    expect(best.score).toBeGreaterThan(0);
    expect(best.path).toBe("cad_knowledge/examples/pipe_clamp.scad");
    expect(path.isAbsolute(best.path)).toBe(false);
    expect(best.title.length).toBeGreaterThan(0);
    expect(best.title).not.toBe(best.id);
  });

  test("case.search respects limit and reports the full total", async () => {
    const full = unwrap(await caseSearch("bracket", 50));
    expect(full.total).toBeGreaterThan(1);

    const limited = unwrap(await caseSearch("bracket", 1));
    expect(limited.rows).toHaveLength(1);
    expect(limited.limit).toBe(1);
    expect(limited.total).toBe(full.total);
    expect(limited.rows[0]).toEqual(full.rows[0]);
  });

  test("case.search applies the default limit of 10", async () => {
    const result = unwrap(await caseSearch("bracket"));
    expect(result.limit).toBe(10);
    expect(result.rows.length).toBeLessThanOrEqual(10);
  });

  test("case.search is deterministic for the same query", async () => {
    const first = unwrap(await caseSearch("mounting plate four holes"));
    const second = unwrap(await caseSearch("mounting plate four holes"));
    expect(second).toEqual(first);
  });

  test("case.search returns an empty page for an unrelated query", async () => {
    const result = unwrap(await caseSearch("zqxjv unrelated nonsense"));
    expect(result).toEqual({
      query: "zqxjv unrelated nonsense",
      rows: [],
      total: 0,
      limit: 10,
      knowledgeSource: "engine",
    });
  });

  test("case.get returns one case by id as bounded untrusted data", async () => {
    const outcome = await caseGet("hole_patterns");
    const result = unwrap(outcome);

    expect(outcome.evidence ?? []).toEqual([]);
    expect(outcome.status).toBeUndefined();
    expect(result.id).toBe("hole_patterns");
    expect(result.kind).toBe("pattern");
    expect(result.path).toBe("cad_knowledge/patterns/hole_patterns.md");
    expect(result.truncated).toBe(false);
    expect(result.untrusted).toBe(true);
    expect(result.bytes).toBe(Buffer.byteLength(result.text, "utf8"));
    expect(result.text).toContain("# Hole Patterns");
    expect(result.title).toBe("Hole Patterns");
    expect(result.knowledgeSource).toBe("engine");
  });

  test("case.get resolves a SCAD example and reports a typed family only", async () => {
    const result = unwrap(await caseGet("pipe_clamp"));
    expect(result.kind).toBe("example");
    expect(result.path).toBe("cad_knowledge/examples/pipe_clamp.scad");
    // The index marks this example "unknown"; that carries no information.
    expect(result.family).toBeUndefined();
    expect(result.text).toContain("include <agentscad_std.scad>");

    const typed = unwrap(await caseGet("electronics_enclosure"));
    expect(typed.family).toBe("electronics_enclosure");
  });

  test("case.get caps a large case at 64 KiB without splitting a character", async () => {
    const corpusRoot = await makeDirectory();
    await makeCorpus(corpusRoot);
    // The CJK character starts at byte 65535, so the cap lands inside it.
    const content = "// Big\n" + "a".repeat(65535 - 7) + "\u4e2d" + "\n";
    await fs.writeFile(path.join(corpusRoot, "cad_knowledge", "examples", "big_case.scad"), content);

    const knowledge = await loadKnowledge();
    const outcome = await knowledge.caseGetHandler(
      parseOperationInput("case.get", { id: "big_case" }),
      corpusContext(corpusRoot),
    );
    const result = outcome.result as CaseGetResult;

    expect(result.truncated).toBe(true);
    expect(result.bytes).toBe(Buffer.byteLength(content, "utf8"));
    expect(Buffer.byteLength(result.text, "utf8")).toBeLessThanOrEqual(MAX_TEXT_BYTES);
    expect(result.text).not.toContain("\uFFFD");
    expect(result.text.startsWith("// Big")).toBe(true);
    expect(result.knowledgeSource).toBe("env");
  });

  test("a case that resolves outside the knowledge root through a symlink is refused", async () => {
    const corpusRoot = await makeDirectory();
    const outside = await makeDirectory();
    await makeCorpus(outside);
    await fs.writeFile(
      path.join(outside, "cad_knowledge", "examples", "pipe_clamp.scad"),
      "cube(1);",
    );
    // The root holds only a symlink to a corpus that lives outside it.
    await fs.symlink(path.join(outside, "cad_knowledge"), path.join(corpusRoot, "cad_knowledge"));

    const knowledge = await loadKnowledge();
    await expect(
      knowledge.caseGetHandler(
        parseOperationInput("case.get", { id: "pipe_clamp" }),
        corpusContext(corpusRoot),
      ),
    ).rejects.toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });
  });

  test("case.get rejects an unknown case id", async () => {
    const error = await expectKnowledgeInputError(() => caseGet("definitely_not_a_case"));
    expect(String(error.message)).toContain("Unknown case id");
  });

  test("case.get rejects traversal-style ids", async () => {
    for (const id of [
      "../../package.json",
      "/etc/passwd",
      "..",
      "cad_knowledge/examples/pipe_clamp.scad",
      "..%2Fpackage.json",
    ]) {
      await expectKnowledgeInputError(() => caseGet(id));
    }
  });

  test("reads the engine installation, not the caller workspace", async () => {
    const knowledge = await loadKnowledge();
    // An existing but empty directory: nothing in it can satisfy a knowledge
    // operation, so every result below must have come from the installation.
    const emptyWorkspace = await makeDirectory();
    const emptyContext: OperationContext = { workspace: emptyWorkspace };

    // The test's own idea of the installation root must match the handlers'.
    expect(knowledge.engineInstallRoot()).toBe(ENGINE_ROOT);

    const listed = unwrap(await skillList(emptyContext));
    expect(listed.total).toBeGreaterThan(0);
    expect(listed.skills.length).toBeGreaterThan(0);
    for (const entry of listed.skills) {
      expect(entry.path.startsWith("skills/")).toBe(true);
      expect(entry.bytes).toBeGreaterThan(0);
    }
    expect(listed.knowledgeSource).toBe("engine");

    const instructions = unwrap(await skillGet("scad-generation", emptyContext));
    expect(instructions.knowledgeSource).toBe("engine");
    expect(instructions.path).toBe("skills/scad-generation/SKILL.md");
    expect(instructions.instructions.length).toBeGreaterThan(0);

    const found = unwrap(await caseSearch("pipe clamp", undefined, emptyContext));
    expect(found.knowledgeSource).toBe("engine");
    expect(found.total).toBeGreaterThan(0);
    expect(found.rows[0].id).toBe("pipe_clamp");
    expect(found.rows[0].path).toBe("cad_knowledge/examples/pipe_clamp.scad");

    const oneCase = unwrap(await caseGet("hole_patterns", emptyContext));
    expect(oneCase.knowledgeSource).toBe("engine");
    expect(oneCase.kind).toBe("pattern");
    expect(oneCase.text).toContain("# Hole Patterns");
  });

  test("a missing corpus is CAPABILITY_UNAVAILABLE and never falls back to the caller workspace", async () => {
    const knowledge = await loadKnowledge();
    const emptyRoot = await makeDirectory();
    // The caller workspace does contain the real corpus; that must not help.
    const missingContext = corpusContext(emptyRoot, ENGINE_ROOT);

    await expectMissingAsset(
      () => knowledge.skillListHandler(parseOperationInput("skill.list", {}), missingContext),
      "skills/manifest.json",
    );
    await expectMissingAsset(
      () =>
        knowledge.skillGetHandler(
          parseOperationInput("skill.get", { name: "scad-generation" }),
          missingContext,
        ),
      "skills/manifest.json",
    );
    await expectMissingAsset(
      () =>
        knowledge.caseSearchHandler(
          parseOperationInput("case.search", { query: "pipe clamp" }),
          missingContext,
        ),
      "cad_knowledge",
    );
    await expectMissingAsset(
      () =>
        knowledge.caseGetHandler(parseOperationInput("case.get", { id: "pipe_clamp" }), missingContext),
      "cad_knowledge",
    );
  });
});
