import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { boxStl, mergeStl, tubeStl } from "@/lib/geometry/__tests__/solids";
import {
  exitCodeForResponse,
  type ModelEvalResult,
  type ModelEvidenceResult,
  type ModelRollbackResult,
} from "@/lib/core/contracts";
import { runOperation } from "@/lib/core/run-operation";
import { sha256Of } from "@/lib/core/workspace/files";
import { createAgentSCAD } from "@/sdk";
import { computeModelDelta } from "../model-delta";
import {
  commitRevision,
  computeModelEvalDigest,
  createStagingDir,
  lookupVerifiedCache,
  modelStateRoot,
  readHead,
  readRevisionManifest,
  recoverStaleStaging,
  rollbackRevision,
  verifyRevisionIntegrity,
} from "../workspace-tx";
import { MODEL_EVAL_CONTRACT_VERSION, type ModelEvidenceManifest } from "@/lib/core/contracts/model-eval";

const CLI = path.resolve(import.meta.dir, "..", "..", "..", "..", "cli", "agentscad.ts");

let workspaceA: string;
let workspaceB: string;
let outside: string;
let fakeOpenScadDir: string;
let fakeOpenScadExe: string;

const PLATE_SCAD = "width = 60;\ndepth = 40;\nthickness = 5;\ncube([width, depth, thickness]);\n";
const SPACER_SCAD = "// spacer\nod = 20;\nid = 10;\nh = 8;\n";
const BRACKET_SCAD = "// bracket\ntwo_shells = true;\n";
const MALFORMED_SCAD = "cube([10, 20;\n";

function baseManifest(overrides: Partial<Omit<ModelEvidenceManifest, "revisionId" | "parentRevisionId" | "createdAt" | "artifacts">> = {}) {
  const contentDigest = sha256Of(JSON.stringify(overrides) + "base");
  return {
    schemaVersion: "1.0" as const,
    contractVersion: MODEL_EVAL_CONTRACT_VERSION,
    contentDigest,
    sourceSha256: sha256Of(PLATE_SCAD),
    effectiveSourceSha256: sha256Of(PLATE_SCAD),
    meshSha256: null,
    stepSha256: null,
    normalizedParams: { width: 60 },
    constraints: {},
    outputs: ["stl" as const],
    strict: true,
    units: "mm" as const,
    backend: "native",
    verdict: "PASS" as const,
    reviewRequired: false,
    measurements: {
      units: "mm" as const,
      bounds: { min: [0, 0, 0], max: [60, 40, 5], size: [60, 40, 5] },
      triangles: 12,
      vertices: 8,
      watertight: true,
      componentCount: 1,
      genus: 0,
      volumeMm3: 12000,
    },
    checks: [
      { id: "C001", category: "structural" as const, status: "PASS" as const, required: true, reason: "ok", scope: "s" },
    ],
    checkSummary: { pass: 1, fail: 0, error: 0, skip: 0, notRun: 0, warn: 0 },
    delta: computeModelDelta(null, {
      sourceSha256: sha256Of(PLATE_SCAD),
      meshSha256: null,
      stepSha256: null,
      normalizedParams: { width: 60 },
      measurements: null,
      checks: [],
    }),
    warnings: [],
    scope: "unit test",
    ...overrides,
  };
}

beforeAll(async () => {
  workspaceA = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-tx-a-"));
  workspaceB = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-tx-b-"));
  outside = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-outside-"));
  fakeOpenScadDir = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-stub-bin-"));
  await fs.writeFile(path.join(outside, "escape.scad"), PLATE_SCAD);
  await fs.writeFile(path.join(workspaceA, "plate.scad"), PLATE_SCAD);
  await fs.writeFile(path.join(workspaceA, "spacer.scad"), SPACER_SCAD);
  await fs.writeFile(path.join(workspaceA, "bracket.scad"), BRACKET_SCAD);
  await fs.writeFile(path.join(workspaceA, "malformed.scad"), MALFORMED_SCAD);

  // On POSIX (macOS/Linux), run a plain JS executable script with the current
  // runtime shebang (avoids Gatekeeper/signing and slow 100 MB compile issues).
  // On Windows, execFile cannot spawn shebangs without a shell, so compile .exe.
  const stubCode = `
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("OpenSCAD version 2025.01.01-test-stub"); process.exit(0); }
if (args.includes("--help")) { console.log("--backend"); process.exit(0); }
const logPath = process.env.STUB_OPENSCAD_LOG;
if (logPath) appendFileSync(logPath, "render\\n");
const outIdx = args.indexOf("-o");
const outFile = outIdx >= 0 ? args[outIdx + 1] : "";
const inFile = args[args.length - 1] ?? "";
const src = readFileSync(inFile, "utf8");
if (src.includes("SLEEP_SLOW")) {
  setTimeout(() => {}, 60000);
} else if (src.includes("cube([10, 20;")) {
  console.error("ERROR: Parser error: syntax error in file " + inFile + ", line 1");
  process.exit(1);
} else {
  const mkBox = (min, max) => {
    const [x0,y0,z0]=min,[x1,y1,z1]=max;
    const c=[[x0,y0,z0],[x1,y0,z0],[x1,y1,z0],[x0,y1,z0],[x0,y0,z1],[x1,y0,z1],[x1,y1,z1],[x0,y1,z1]];
    const q=(p,r,s,t)=>[[c[p],c[r],c[s]],[c[p],c[s],c[t]]];
    return [...q(0,3,2,1),...q(4,5,6,7),...q(0,1,5,4),...q(1,2,6,5),...q(2,3,7,6),...q(3,0,4,7)];
  };
  const mkTube = (or,ir,h,seg) => {
    const ring=(r,z)=>Array.from({length:seg},(_,i)=>{const a=2*Math.PI*i/seg;return [r*Math.cos(a),r*Math.sin(a),z];});
    const ob=ring(or,0),ot=ring(or,h),ib=ring(ir,0),it=ring(ir,h),tris=[];
    for(let i=0;i<seg;i++){const j=(i+1)%seg;
      tris.push([ob[i],ob[j],ot[j]],[ob[i],ot[j],ot[i]],[ib[i],it[j],ib[j]],[ib[i],it[i],it[j]],
        [ob[i],ib[j],ob[j]],[ob[i],ib[i],ib[j]],[ot[i],ot[j],it[j]],[ot[i],it[j],it[i]]);}
    return tris;
  };
  let tris;
  if (src.includes("spacer")) {
    tris = mkTube(10, 5, 8, 24);
  } else if (src.includes("bracket")) {
    tris = [...mkBox([0,0,0],[40,30,5]), ...mkBox([0,0,5.5],[40,5,30])];
  } else {
    const wMatch = src.match(/width\\s*=\\s*([0-9.]+)/);
    const dMatch = src.match(/depth\\s*=\\s*([0-9.]+)/);
    const tMatch = src.match(/thickness\\s*=\\s*([0-9.]+)/);
    const w = wMatch ? Number(wMatch[1]) : 60;
    const d = dMatch ? Number(dMatch[1]) : 40;
    const t = tMatch ? Number(tMatch[1]) : 5;
    tris = mkBox([0,0,0],[w,d,t]);
  }
  const buf = Buffer.alloc(84 + tris.length * 50);
  buf.writeUInt32LE(tris.length, 80);
  tris.forEach((tri, idx) => {
    const base = 84 + idx * 50 + 12;
    tri.forEach((v, vi) => v.forEach((val, k) => buf.writeFloatLE(val, base + vi * 12 + k * 4)));
  });
  writeFileSync(outFile, buf);
}
`;
  if (process.platform === "win32") {
    const stubSrc = path.join(fakeOpenScadDir, "stub.mjs");
    fakeOpenScadExe = path.join(fakeOpenScadDir, "fake-openscad.exe");
    await fs.writeFile(stubSrc, stubCode, "utf8");
    const built = spawnSync(process.execPath, ["build", "--compile", stubSrc, "--outfile", fakeOpenScadExe], {
      encoding: "utf8",
      timeout: 60_000,
    });
    if (built.status !== 0) {
      throw new Error("Failed to compile stub executable: " + built.stderr + built.stdout);
    }
  } else {
    fakeOpenScadExe = path.join(fakeOpenScadDir, "fake-openscad");
    await fs.writeFile(fakeOpenScadExe, `#!${process.execPath}\n${stubCode}`, { mode: 0o755 });
    await fs.chmod(fakeOpenScadExe, 0o755);
  }
});

afterAll(async () => {
  await Promise.all([
    fs.rm(workspaceA, { recursive: true, force: true }),
    fs.rm(workspaceB, { recursive: true, force: true }),
    fs.rm(outside, { recursive: true, force: true }),
    fs.rm(fakeOpenScadDir, { recursive: true, force: true }),
  ]);
});

describe("model.eval contracts and boundaries", () => {
  test("rejects mutually exclusive source violations, bad units, and tolerance weakening", async () => {
    const both = await runOperation("model.eval", { source: PLATE_SCAD, sourcePath: "plate.scad", units: "mm" }, { workspace: workspaceA });
    expect(both.errors[0]?.code).toBe("INVALID_INPUT");

    const badUnits = await runOperation("model.eval", { source: PLATE_SCAD, units: "in" }, { workspace: workspaceA });
    expect(badUnits.errors[0]?.code).toBe("INVALID_INPUT");

    const weakTol = await runOperation("model.eval", {
      source: PLATE_SCAD,
      units: "mm",
      constraints: { expectedBbox: [60, 40, 5], bboxToleranceMm: 3.1 },
    }, { workspace: workspaceA });
    expect(weakTol.errors[0]?.code).toBe("INVALID_INPUT");

    const stepSolidsWithoutStep = await runOperation("model.eval", {
      source: PLATE_SCAD,
      units: "mm",
      outputs: ["stl"],
      stepClosedSolids: "any",
    }, { workspace: workspaceA });
    expect(stepSolidsWithoutStep.errors[0]?.code).toBe("INVALID_INPUT");
  });

  test("rejects path traversal and external absolute paths", async () => {
    const traversal = await runOperation("model.eval", { sourcePath: "../escape.scad", units: "mm" }, { workspace: workspaceA });
    expect(traversal.errors[0]?.code).toBe("PATH_OUTSIDE_WORKSPACE");

    const absOutside = await runOperation("model.eval", { sourcePath: path.join(outside, "escape.scad"), units: "mm" }, { workspace: workspaceA });
    expect(absOutside.errors[0]?.code).toBe("PATH_OUTSIDE_WORKSPACE");
  });

  test("rejects backend mismatch without silent substitution", async () => {
    const prev = process.env.AGENTSCAD_OPENSCAD_BACKEND;
    process.env.AGENTSCAD_OPENSCAD_BACKEND = "native";
    try {
      const resp = await runOperation("model.eval", { source: PLATE_SCAD, units: "mm", backend: "wasm" }, { workspace: workspaceA });
      expect(resp.errors[0]?.code).toBe("CAPABILITY_UNAVAILABLE");
    } finally {
      if (prev === undefined) delete process.env.AGENTSCAD_OPENSCAD_BACKEND;
      else process.env.AGENTSCAD_OPENSCAD_BACKEND = prev;
    }
  });

  test("honestly fails with MISSING_DEPENDENCY when OpenSCAD is absent", async () => {
    const prevBin = process.env.OPENSCAD_BIN;
    const prevBackend = process.env.AGENTSCAD_OPENSCAD_BACKEND;
    process.env.OPENSCAD_BIN = path.join(workspaceA, "does-not-exist-openscad");
    process.env.AGENTSCAD_OPENSCAD_BACKEND = "native";
    try {
      const resp = await runOperation("model.eval", { source: PLATE_SCAD, units: "mm" }, { workspace: workspaceA });
      expect(resp.success).toBe(false);
      expect(resp.errors[0]?.code).toBe("MISSING_DEPENDENCY");
      expect(await readHead(workspaceA)).toBeNull();
    } finally {
      if (prevBin === undefined) delete process.env.OPENSCAD_BIN;
      else process.env.OPENSCAD_BIN = prevBin;
      if (prevBackend === undefined) delete process.env.AGENTSCAD_OPENSCAD_BACKEND;
      else process.env.AGENTSCAD_OPENSCAD_BACKEND = prevBackend;
    }
  });
});

describe("transactional workspace-tx and delta engine (pure)", () => {
  test("commit, integrity verify, stale parent conflict, corrupt cache fail-closed, recovery, and rollback", async () => {
    const ws = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-tx-pure-"));
    try {
      const s1 = await createStagingDir(ws);
      const stl1 = path.join(s1.dir, "plate.stl");
      const buf1 = boxStl([0, 0, 0], [60, 40, 5]);
      await fs.writeFile(stl1, buf1);

      const testRuntimeIdentity = {
        backend: "native" as const,
        csgBackend: "manifold",
        engine: { kind: "native" as const, path: "/bin/openscad", fingerprint: "sha256:abc|ver:2025.01", version: "2025.01" },
        meshValidator: { installed: false, pythonPath: null, scriptSha256: null },
        cacheable: true,
        uncacheableReasons: [],
      };
      const digest1 = computeModelEvalDigest({
        schemaVersion: "1.0",
        contractVersion: MODEL_EVAL_CONTRACT_VERSION,
        sourceSha256: sha256Of(PLATE_SCAD),
        normalizedParams: { width: 60 },
        units: "mm",
        backendIdentity: testRuntimeIdentity.engine.fingerprint,
        runtimeIdentity: testRuntimeIdentity,
        dependencies: [],
        outputs: ["stl"],
        constraints: { expectedBbox: [60, 40, 5] },
        strict: true,
      });

      const c1 = await commitRevision({
        workspace: ws,
        expectedParentRevision: null,
        manifest: baseManifest({ contentDigest: digest1, meshSha256: sha256Of(buf1) }),
        sourceText: PLATE_SCAD,
        stagedArtifacts: [{ format: "stl", filename: "plate.stl", stagedPath: stl1, role: "mesh" }],
        cacheDigest: digest1,
      });
      expect(c1.manifest.parentRevisionId).toBeNull();
      expect((await verifyRevisionIntegrity(ws, c1.manifest.revisionId)).ok).toBe(true);
      expect(await lookupVerifiedCache(ws, digest1)).not.toBeNull();

      // Same source with changed constraints yields a different digest (cannot reuse stale PASS).
      const digestDifferentConstraints = computeModelEvalDigest({
        schemaVersion: "1.0",
        contractVersion: MODEL_EVAL_CONTRACT_VERSION,
        sourceSha256: sha256Of(PLATE_SCAD),
        normalizedParams: { width: 60 },
        units: "mm",
        backendIdentity: testRuntimeIdentity.engine.fingerprint,
        runtimeIdentity: testRuntimeIdentity,
        dependencies: [],
        outputs: ["stl"],
        constraints: { expectedBbox: [80, 40, 5] },
        strict: true,
      });
      expect(digestDifferentConstraints).not.toBe(digest1);
      expect(await lookupVerifiedCache(ws, digestDifferentConstraints)).toBeNull();

      // Stale parent rejected with CONFLICT.
      await expect(commitRevision({
        workspace: ws,
        expectedParentRevision: null,
        manifest: baseManifest({ contentDigest: sha256Of("stale") }),
        sourceText: PLATE_SCAD,
        stagedArtifacts: [],
      })).rejects.toMatchObject({ code: "CONFLICT" });

      // Commit revision 2 with width=80.
      const s2 = await createStagingDir(ws);
      const stl2 = path.join(s2.dir, "plate.stl");
      const buf2 = boxStl([0, 0, 0], [80, 40, 5]);
      await fs.writeFile(stl2, buf2);
      const wideScad = PLATE_SCAD.replace("60", "80");
      const c2 = await commitRevision({
        workspace: ws,
        expectedParentRevision: c1.manifest.revisionId,
        manifest: baseManifest({
          contentDigest: sha256Of("rev2"),
          sourceSha256: sha256Of(wideScad),
          effectiveSourceSha256: sha256Of(wideScad),
          meshSha256: sha256Of(buf2),
          normalizedParams: { width: 80 },
          measurements: {
            units: "mm",
            bounds: { min: [0, 0, 0], max: [80, 40, 5], size: [80, 40, 5] },
            triangles: 12,
            vertices: 8,
            watertight: true,
            componentCount: 1,
            genus: 0,
            volumeMm3: 16000,
          },
        }),
        sourceText: wideScad,
        stagedArtifacts: [{ format: "stl", filename: "plate.stl", stagedPath: stl2, role: "mesh" }],
      });

      const delta = computeModelDelta(c1.manifest, {
        sourceSha256: c2.manifest.effectiveSourceSha256,
        meshSha256: c2.manifest.meshSha256,
        stepSha256: null,
        normalizedParams: c2.manifest.normalizedParams,
        measurements: c2.manifest.measurements,
        checks: c2.manifest.checks,
      });
      expect(delta.hasPrevious).toBe(true);
      expect(delta.parameterChanges).toEqual([{ name: "width", status: "modified", previous: 60, next: 80 }]);
      expect(delta.geometry.bboxDeltaMm).toEqual([20, 0, 0]);
      expect(delta.geometry.volumeDeltaMm3).toBe(4000);

      // Accepted directory matches rev2 geometry.
      const acceptedDir = path.join(modelStateRoot(ws), "accepted");
      expect(sha256Of(await fs.readFile(path.join(acceptedDir, "plate.stl")))).toBe(sha256Of(buf2));

      // Rollback restores BOTH metadata (head.json) AND geometry bytes (accepted/plate.stl)!
      const rolled = await rollbackRevision({ workspace: ws, targetRevisionId: c1.manifest.revisionId });
      expect(rolled.previousRevisionId).toBe(c2.manifest.revisionId);
      expect((await readHead(ws))?.revisionId).toBe(c1.manifest.revisionId);
      expect(sha256Of(await fs.readFile(path.join(acceptedDir, "plate.stl")))).toBe(sha256Of(buf1));
      expect(await fs.readFile(path.join(acceptedDir, "source.scad"), "utf8")).toBe(PLATE_SCAD);

      // Corrupt cache entry fails closed and gets deleted.
      const cacheFile = path.join(modelStateRoot(ws), "cache", `${digest1}.json`);
      await fs.writeFile(cacheFile, "{not json", "utf8");
      expect(await lookupVerifiedCache(ws, digest1)).toBeNull();
      await expect(fs.stat(cacheFile)).rejects.toThrow();

      // Orphaned staging recovery cleans up tx-* without touching head.json.
      const orphan = await createStagingDir(ws);
      const removed = await recoverStaleStaging(ws);
      expect(removed).toContain(orphan.txId);
      expect((await readHead(ws))?.revisionId).toBe(c1.manifest.revisionId);

      // Tampering with rev2 artifact blocks rollback to rev2 (fail closed).
      const rev2Stl = path.join(modelStateRoot(ws), "revisions", c2.manifest.revisionId, "artifacts", "plate.stl");
      await fs.writeFile(rev2Stl, "corrupted bytes");
      await expect(rollbackRevision({ workspace: ws, targetRevisionId: c2.manifest.revisionId })).rejects.toMatchObject({
        code: "CONFLICT",
      });
      expect((await readHead(ws))?.revisionId).toBe(c1.manifest.revisionId);

      // Separate workspace remains isolated.
      expect(await readHead(workspaceB)).toBeNull();

      // Corrupt head.json fails closed.
      await fs.writeFile(path.join(modelStateRoot(ws), "head.json"), "{bad", "utf8");
      await expect(readHead(ws)).rejects.toMatchObject({ code: "CONFLICT" });
    } finally {
      await fs.rm(ws, { recursive: true, force: true });
    }
  });
});

describe("end-to-end model.eval pipeline (harness-stubbed renderer; NOT real OpenSCAD parity)", () => {
  test("plate commit, edit delta, cache hit, changed-constraint FAIL, NOT_RUN, malformed, abort, timeout, STEP, evidence & rollback", async () => {
    const ws = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-eval-e2e-"));
    const callLog = path.join(ws, "render-calls.log");
    await fs.writeFile(path.join(ws, "plate.scad"), PLATE_SCAD);
    await fs.writeFile(path.join(ws, "spacer.scad"), SPACER_SCAD);
    await fs.writeFile(path.join(ws, "bracket.scad"), BRACKET_SCAD);
    await fs.writeFile(path.join(ws, "malformed.scad"), MALFORMED_SCAD);
    await fs.writeFile(path.join(ws, "slow.scad"), "SLEEP_SLOW = 1;\ncube(1);\n");

    const script = `
import { createAgentSCAD } from "@/sdk";
import { readFileSync } from "node:fs";
import path from "node:path";
const ws = ${JSON.stringify(ws)};
const logPath = ${JSON.stringify(callLog)};
const calls = () => { try { return readFileSync(logPath, "utf8").trim().split("\\n").filter(Boolean).length; } catch { return 0; } };
const cad = createAgentSCAD({ workspace: ws });

const must = (label: string, res: { result: unknown; errors: unknown[] }) => {
  if (!res.result) throw new Error(label + " failed: " + JSON.stringify(res.errors));
  return res.result as any;
};

// 1. Initial plate eval + commit (rev1)
const r1 = await cad.evalModel({ sourcePath: "plate.scad", units: "mm", constraints: { expectedBbox: [60, 40, 5] }, outputs: ["stl"] });
const rev1 = must("r1", r1).revisionId!;
const callsAfter1 = calls();

// 2. Repeated identical eval -> verified cacheHit, 0 new renders
const r1Cached = await cad.evalModel({ sourcePath: "plate.scad", units: "mm", constraints: { expectedBbox: [60, 40, 5] }, outputs: ["stl"] });
must("r1Cached", r1Cached);
const callsAfterCache = calls();

// 3. Same source, changed constraints -> CANNOT reuse stale PASS
const rBadConstraint = await cad.evalModel({ sourcePath: "plate.scad", units: "mm", constraints: { expectedBbox: [100, 40, 5] }, outputs: ["stl"] });
must("rBadConstraint", rBadConstraint);

// 4. Tighter tolerance fails even inside +-3mm
const rTightTol = await cad.evalModel({ sourcePath: "plate.scad", units: "mm", constraints: { expectedBbox: [61, 40, 5], bboxToleranceMm: 0.5 }, outputs: ["stl"] });
must("rTightTol", rTightTol);

// 5. Required manufacturing constraint stays NOT_RUN without Python validator (blocks commit)
const rNotRun = await cad.evalModel({ sourcePath: "plate.scad", units: "mm", constraints: { minWallThicknessMm: 1.5 }, outputs: ["stl"] });
must("rNotRun", rNotRun);

// 6. Parameter edit width 60 -> 80 (rev2) with exact delta
const r2 = await cad.evalModel({ sourcePath: "plate.scad", units: "mm", values: { width: 80 }, constraints: { expectedBbox: [80, 40, 5], expectedVolumeMm3: { value: 16000, toleranceMm3: 1 } }, outputs: ["stl", "step"], expectedParentRevision: rev1 });
const rev2 = must("r2", r2).revisionId!;

// 7. Malformed SCAD fails explicitly, preserves rev2
const rMalformed = await cad.evalModel({ sourcePath: "malformed.scad", units: "mm" });

// 8. Stale expectedParentRevision rejected with CONFLICT
const rStale = await cad.evalModel({ sourcePath: "plate.scad", units: "mm", values: { width: 90 }, expectedParentRevision: rev1 });

// 9. Undeclared parameter rejected in strict mode
const rUndeclared = await cad.evalModel({ sourcePath: "plate.scad", units: "mm", values: { unknown_param: 5 }, strict: true });

// 10. Spacer genus=1 through-hole check
const rSpacer = await cad.evalModel({ sourcePath: "spacer.scad", units: "mm", constraints: { expectedThroughHoles: 1 }, commit: false });

// 11. Bracket multi-component rejected by default, passes when explicitly allowed
const rBracketFail = await cad.evalModel({ sourcePath: "bracket.scad", units: "mm", commit: false });
const rBracketPass = await cad.evalModel({ sourcePath: "bracket.scad", units: "mm", constraints: { allowMultipleComponents: true, expectedComponentCount: 2 }, commit: false });

// 12. Cancellation returns CANCELLED, preserves rev2
const rCancel = await cad.evalModel({ sourcePath: "plate.scad", units: "mm" }, { signal: AbortSignal.abort() });

// 13. Timeout returns TIMEOUT, preserves rev2
const rTimeout = await cad.evalModel({ sourcePath: "slow.scad", units: "mm", timeoutMs: 1200 });

// 14. Full evidence readback for rev2
const ev2 = await cad.getModelEvidence({ revisionId: rev2, includeSource: true });

// 15. Atomic rollback to rev1 restores metadata + geometry
const rb = await cad.rollbackModel({ revisionId: rev1, expectedCurrentRevision: rev2 });
const evHead = await cad.getModelEvidence({});

console.log(JSON.stringify({
  r1: { verdict: r1.result!.verdict, committed: r1.result!.committed, cacheHit: r1.result!.cacheHit, rev1, callsAfter1 },
  r1Cached: { verdict: r1Cached.result!.verdict, cacheHit: r1Cached.result!.cacheHit, callsAfterCache },
  rBadConstraint: { verdict: rBadConstraint.result!.verdict, committed: rBadConstraint.result!.committed, cacheHit: rBadConstraint.result!.cacheHit, revAfter: rBadConstraint.result!.revisionId, artifacts: rBadConstraint.result!.artifacts },
  rTightTol: { verdict: rTightTol.result!.verdict, committed: rTightTol.result!.committed },
  rNotRun: { verdict: rNotRun.result!.verdict, committed: rNotRun.result!.committed, reviewRequired: rNotRun.result!.reviewRequired },
  r2: { verdict: r2.result!.verdict, committed: r2.result!.committed, parent: r2.result!.parentRevisionId, delta: r2.result!.delta, stepSha: Boolean(r2.result!.stepSha256), artifacts: r2.result!.artifacts.map(a => a.format) },
  rMalformed: { success: rMalformed.success, code: rMalformed.errors[0]?.code },
  rStale: { success: rStale.success, code: rStale.errors[0]?.code },
  rUndeclared: { success: rUndeclared.success, code: rUndeclared.errors[0]?.code },
  rSpacer: { verdict: rSpacer.result!.verdict, genus: rSpacer.result!.measurements?.genus },
  rBracketFail: { verdict: rBracketFail.result!.verdict },
  rBracketPass: { verdict: rBracketPass.result!.verdict },
  rCancel: { code: rCancel.errors[0]?.code, status: rCancel.status },
  rTimeout: { code: rTimeout.errors[0]?.code, status: rTimeout.status },
  ev2: { hasSource: Boolean(ev2.result!.source?.includes("width = 80")), checkCount: ev2.result!.manifest.checks.length },
  rb: { prev: rb.result!.previousRevisionId, restored: rb.result!.restoredRevisionId },
  evHeadRev: evHead.result!.revisionId,
  acceptedSource: readFileSync(path.join(ws, ".agentscad", "model-state", "accepted", "source.scad"), "utf8"),
}));
`;
    const proc = spawnSync(process.execPath, ["-e", script], {
      cwd: path.resolve(import.meta.dir, "..", "..", "..", "..", ".."),
      encoding: "utf8",
      timeout: 30_000,
      env: {
        ...process.env,
        OPENSCAD_BIN: fakeOpenScadExe,
        STUB_OPENSCAD_LOG: callLog,
        AGENTSCAD_OPENSCAD_BACKEND: "native",
        AGENTSCAD_OPENSCAD_CSG_BACKEND: "manifold",
        AGENTSCAD_MESH_VALIDATOR_DIR: path.join(ws, "no-validator"),
      },
    });
    try {
      expect(proc.status, proc.stdout + "\n" + proc.stderr).toBe(0);
      const data = JSON.parse(proc.stdout.trim());
      expect(data.r1.verdict).toBe("PASS");
      expect(data.r1.committed).toBe(true);
      expect(data.r1.callsAfter1).toBe(1);
      expect(data.r1Cached.cacheHit).toBe(true);
      expect(data.r1Cached.callsAfterCache).toBe(1);
      expect(data.rBadConstraint.verdict).toBe("FAIL");
      expect(data.rBadConstraint.committed).toBe(false);
      expect(data.rBadConstraint.cacheHit).toBe(false);
      expect(data.rBadConstraint.revAfter).toBe(data.r1.rev1);
      expect(data.rBadConstraint.artifacts).toEqual([]);
      expect(data.rTightTol.verdict).toBe("FAIL");
      expect(data.rTightTol.committed).toBe(false);
      expect(data.rNotRun.verdict).toBe("NOT_RUN");
      expect(data.rNotRun.committed).toBe(false);
      expect(data.rNotRun.reviewRequired).toBe(true);
      expect(data.r2.verdict).toBe("PASS");
      expect(data.r2.committed).toBe(true);
      expect(data.r2.parent).toBe(data.r1.rev1);
      expect(data.r2.delta.geometry.bboxDeltaMm).toEqual([20, 0, 0]);
      expect(data.r2.delta.geometry.volumeDeltaMm3).toBe(4000);
      expect(data.r2.stepSha).toBe(true);
      expect(data.r2.artifacts.sort()).toEqual(["scad", "step", "stl"]);
      expect(data.rMalformed.success).toBe(false);
      expect(data.rMalformed.code).toBe("COMPILE_FAILED");
      expect(data.rStale.code).toBe("CONFLICT");
      expect(data.rUndeclared.code).toBe("PARAMETER_INVALID");
      expect(data.rSpacer.verdict).toBe("PASS");
      expect(data.rSpacer.genus).toBe(1);
      expect(data.rBracketFail.verdict).toBe("FAIL");
      expect(data.rBracketPass.verdict).toBe("PASS");
      expect(data.rCancel.code).toBe("CANCELLED");
      expect(data.rTimeout.code).toBe("TIMEOUT");
      expect(data.ev2.hasSource).toBe(true);
      expect(data.ev2.checkCount).toBeGreaterThanOrEqual(5);
      expect(data.rb.restored).toBe(data.r1.rev1);
      expect(data.evHeadRev).toBe(data.r1.rev1);
      expect(data.acceptedSource).toContain("width = 60;");
    } finally {
      await fs.rm(ws, { recursive: true, force: true });
    }
  }, 35_000);

  test("CLI model eval --json routes through shared handler", () => {
    const res = spawnSync(process.execPath, [
      CLI, "model", "eval", "plate.scad", "--workspace", workspaceA,
      "--units", "mm", "--bbox", "60,40,5", "--json", "--no-commit",
    ], {
      encoding: "utf8",
      timeout: 15_000,
      env: {
        ...process.env,
        OPENSCAD_BIN: fakeOpenScadExe,
        AGENTSCAD_OPENSCAD_BACKEND: "native",
      },
    });
    expect(res.status, res.stdout + "\n" + res.stderr).toBe(0);
    const parsed = JSON.parse(res.stdout) as { operation: string; result: ModelEvalResult };
    expect(parsed.operation).toBe("model.eval");
    expect(parsed.result.verdict).toBe("PASS");
    expect(parsed.result.committed).toBe(false);
  });
});

// Touch unused imports guard (type checks)
void (0 as unknown as ModelEvidenceResult | ModelRollbackResult);
void mergeStl;
void tubeStl;
void exitCodeForResponse;
void readRevisionManifest;
