import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { MODEL_EVAL_CONTRACT_VERSION, type ModelRuntimeIdentity } from "@/lib/core/contracts/model-eval";
import { sha256Of } from "@/lib/core/workspace/files";
import { resolveRuntimeIdentity, resolveScadDependencies } from "../model-eval-identity";
import { computeModelEvalDigest } from "../workspace-tx";

let workspace: string;
let outside: string;

beforeAll(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-id-ws-"));
  outside = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-id-out-"));
  await fs.writeFile(path.join(outside, "escape.scad"), "w = 10;\n");
});

afterAll(async () => {
  await Promise.all([
    fs.rm(workspace, { recursive: true, force: true }),
    fs.rm(outside, { recursive: true, force: true }),
  ]);
});

function baseDigest(overrides: {
  runtimeIdentity?: Partial<ModelRuntimeIdentity>;
  dependencies?: Array<{ path: string; sha256: string }>;
  libraryEnvHash?: string;
} = {}) {
  const runtimeIdentity: ModelRuntimeIdentity = {
    backend: "native",
    csgBackend: "manifold",
    engine: { kind: "native", path: "/bin/openscad", fingerprint: "sha256:aaa|ver:2025.01", version: "2025.01" },
    meshValidator: { installed: false, pythonPath: null, scriptSha256: null },
    cacheable: true,
    uncacheableReasons: [],
    ...overrides.runtimeIdentity,
  };
  return computeModelEvalDigest({
    schemaVersion: "1.0",
    contractVersion: MODEL_EVAL_CONTRACT_VERSION,
    sourceSha256: sha256Of("cube(10);"),
    normalizedParams: {},
    units: "mm",
    backendIdentity: runtimeIdentity.engine.fingerprint ?? runtimeIdentity.backend,
    runtimeIdentity,
    dependencies: overrides.dependencies ?? [],
    libraryEnvHash: overrides.libraryEnvHash ?? "lib-none",
    outputs: ["stl"],
    constraints: {},
    strict: true,
  });
}

describe("model.eval runtime identity binding", () => {
  test("digest changes on CSG backend, engine fingerprint, validator identity, library env, and dependencies", () => {
    const base = baseDigest();
    const cgal = baseDigest({ runtimeIdentity: { csgBackend: "cgal" } });
    const newEngine = baseDigest({
      runtimeIdentity: {
        engine: { kind: "native", path: "/bin/openscad", fingerprint: "sha256:bbb|ver:2025.02", version: "2025.02" },
      },
    });
    const withValidator = baseDigest({
      runtimeIdentity: {
        meshValidator: { installed: true, pythonPath: "/venv/python", scriptSha256: "sha256:123" },
      },
    });
    const withDep = baseDigest({ dependencies: [{ path: "dims.scad", sha256: sha256Of("w=10;") }] });
    const withDepEdited = baseDigest({ dependencies: [{ path: "dims.scad", sha256: sha256Of("w=20;") }] });
    const withLibEnv = baseDigest({ libraryEnvHash: "lib-custom" });

    expect(new Set([base, cgal, newEngine, withValidator, withDep, withDepEdited, withLibEnv]).size).toBe(7);
  });

  test("missing native executable disables caching (fail closed)", async () => {
    const identity = await resolveRuntimeIdentity("native", {
      ...process.env,
      OPENSCAD_BIN: path.join(workspace, "nonexistent-openscad"),
      AGENTSCAD_OPENSCAD_CSG_BACKEND: "manifold",
    });
    expect(identity.cacheable).toBe(false);
    expect(identity.uncacheableReasons.length).toBeGreaterThan(0);
    expect(identity.csgBackend).toBe("manifold");
  });

  test("invalid WASM runtime path disables caching (fail closed)", async () => {
    const identity = await resolveRuntimeIdentity("wasm", {
      ...process.env,
      AGENTSCAD_OPENSCAD_WASM_PATH: path.join(workspace, "missing-openscad.js"),
      AGENTSCAD_OPENSCAD_CSG_BACKEND: "manifold",
    });
    expect(identity.cacheable).toBe(false);
    expect(identity.uncacheableReasons.length).toBeGreaterThan(0);
  });
});

describe("SCAD include/use dependency scanning", () => {
  test("hashes transitive workspace-local includes and updates digest on edit", async () => {
    const dims = path.join(workspace, "dims.scad");
    const helpers = path.join(workspace, "helpers.scad");
    const main = path.join(workspace, "plate.scad");
    await fs.writeFile(dims, "width = 60;\n");
    await fs.writeFile(helpers, "include <dims.scad>\n");
    await fs.writeFile(main, "use <helpers.scad>\ncube([width, 40, 5]);\n");

    const scan1 = await resolveScadDependencies(await fs.readFile(main, "utf8"), main, workspace);
    expect(scan1.cacheable).toBe(true);
    expect(scan1.unresolvedDependencies).toEqual([]);
    expect(scan1.dependencies.map((d) => d.path)).toEqual(["dims.scad", "helpers.scad"]);

    await fs.writeFile(dims, "width = 80;\n");
    const scan2 = await resolveScadDependencies(await fs.readFile(main, "utf8"), main, workspace);
    expect(scan2.cacheable).toBe(true);
    expect(scan2.dependencies.find((d) => d.path === "dims.scad")?.sha256).not.toBe(
      scan1.dependencies.find((d) => d.path === "dims.scad")?.sha256,
    );
  });

  test("rejects traversal and absolute escapes outside workspace", async () => {
    const main = path.join(workspace, "bad.scad");
    await expect(resolveScadDependencies("include <../escape.scad>\ncube(1);", main, workspace)).rejects.toMatchObject({
      code: "PATH_OUTSIDE_WORKSPACE",
    });
    const absTarget = path.join(outside, "escape.scad");
    await expect(resolveScadDependencies(`use <${absTarget}>\ncube(1);`, main, workspace)).rejects.toMatchObject({
      code: "PATH_OUTSIDE_WORKSPACE",
    });
  });

  test("disables caching for unresolved external/missing includes and ignores comments", async () => {
    const scanUnresolved = await resolveScadDependencies("include <MCAD/boxes.scad>\ncube(1);", null, workspace);
    expect(scanUnresolved.cacheable).toBe(false);
    expect(scanUnresolved.unresolvedDependencies).toEqual(["MCAD/boxes.scad"]);
    expect(scanUnresolved.warnings.length).toBeGreaterThan(0);

    const scanComment = await resolveScadDependencies("// include <../escape.scad>\n/* use <missing.scad> */\ncube(1);", null, workspace);
    expect(scanComment.cacheable).toBe(true);
    expect(scanComment.dependencies).toEqual([]);
    expect(scanComment.unresolvedDependencies).toEqual([]);
  });
});
