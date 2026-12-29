import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runOperation } from "@/lib/core/run-operation";
import { checkCompile } from "@/lib/validation/compile-check";
import { resolveScadDependencies } from "../model-eval-identity";
import { modelStateRoot, verifyRevisionIntegrity } from "../workspace-tx";

let stubDir: string;
let stubExe: string;

/**
 * Compile a native test-local stub executable (harness-stubbed renderer;
 * NOT real OpenSCAD parity) that ACTUALLY reads relative `include <...>` /
 * `use <...>` files from the staged input file's directory, emits OpenSCAD 2026
 * warnings on missing includes, and renders real box STLs from resolved params.
 */
beforeAll(async () => {
  stubDir = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-dep-stub-"));
  const stubCode = `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("OpenSCAD version 2026.10.11-test-stub"); process.exit(0); }
if (args.includes("--help")) { console.log("--backend"); process.exit(0); }
const outFile = args[args.indexOf("-o") + 1];
const inFile = args[args.length - 1];
const seen = new Set();
let missing = false;
function load(file) {
  const real = path.resolve(file);
  if (seen.has(real)) return "";
  seen.add(real);
  const text = readFileSync(real, "utf8");
  let combined = text;
  for (const m of text.matchAll(/(?:include|use)\\s*<([^>]+)>/g)) {
    const dep = path.resolve(path.dirname(real), m[1].trim());
    if (!existsSync(dep)) {
      console.error("WARNING: Can't find include file '" + m[1].trim() + "' in " + real);
      missing = true;
    } else {
      combined += "\\n" + load(dep);
    }
  }
  return combined;
}
const all = load(inFile);
if (all.includes("EMIT_MISSING_INCLUDE_WARNING")) {
  console.error("WARNING: Can't find include file 'dimensions.scad' in " + inFile);
}
if (all.includes("EMIT_UNKNOWN_MODULE_WARNING")) {
  console.error("WARNING: Ignoring unknown module 'missing_boss'");
}
if (all.includes("EMIT_ERROR_ON_EXIT0")) {
  console.error("ERROR: Parser error in file " + inFile);
}
const wMatch = all.match(/\\bw\\s*=\\s*([0-9.]+)/);
const dMatch = all.match(/\\bd\\s*=\\s*([0-9.]+)/);
const tMatch = all.match(/\\bt\\s*=\\s*([0-9.]+)/);
// Simulate fallback is_undef(w)?50:w when dimensions.scad wasn't found.
const w = wMatch && !missing ? Number(wMatch[1]) : 50;
const d = dMatch ? Number(dMatch[1]) : 40;
const t = tMatch ? Number(tMatch[1]) : 5;
const mkBox = (x1, y1, z1) => {
  const c = [[0,0,0],[x1,0,0],[x1,y1,0],[0,y1,0],[0,0,z1],[x1,0,z1],[x1,y1,z1],[0,y1,z1]];
  const q = (p, r, s, u) => [[c[p],c[r],c[s]],[c[p],c[s],c[u]]];
  return [...q(0,3,2,1),...q(4,5,6,7),...q(0,1,5,4),...q(1,2,6,5),...q(2,3,7,6),...q(3,0,4,7)];
};
const tris = mkBox(w, d, t);
const buf = Buffer.alloc(84 + tris.length * 50);
buf.writeUInt32LE(tris.length, 80);
tris.forEach((tri, idx) => {
  const base = 84 + idx * 50 + 12;
  tri.forEach((v, vi) => v.forEach((val, k) => buf.writeFloatLE(val, base + vi * 12 + k * 4)));
});
writeFileSync(outFile, buf);
`;
  if (process.platform === "win32") {
    const stubSrc = path.join(stubDir, "stub.mjs");
    stubExe = path.join(stubDir, "dep-openscad.exe");
    await fs.writeFile(stubSrc, stubCode, "utf8");
    const built = spawnSync(process.execPath, ["build", "--compile", stubSrc, "--outfile", stubExe], {
      encoding: "utf8",
      timeout: 60_000,
    });
    if (built.status !== 0) throw new Error(built.stderr + built.stdout);
  } else {
    stubExe = path.join(stubDir, "dep-openscad");
    await fs.writeFile(stubExe, `#!${process.execPath}\n${stubCode}`, { mode: 0o755 });
    await fs.chmod(stubExe, 0o755);
  }
});

afterAll(async () => {
  await fs.rm(stubDir, { recursive: true, force: true });
});

describe("compile-check missing include wording", () => {
  test("fails closed on OpenSCAD 2026 'Can't find include file', unknown function/variable, and ERROR lines", () => {
    for (const warning of [
      "WARNING: Can't find include file 'dimensions.scad'",
      "WARNING: Can't open include file 'dims.scad'",
      "WARNING: Ignoring unknown module 'foo'",
      "WARNING: Ignoring unknown function 'bar'",
      "ERROR: Parser error: syntax error",
    ]) {
      const check = checkCompile({
        openscad_version: "native",
        render_time_ms: 10,
        stl_triangles: 12,
        stl_vertices: 0,
        png_resolution: null,
        warnings: [warning],
      });
      expect(check.status).toBe("FAIL");
      expect(check.passed).toBe(false);
    }
  });
});

describe("model.eval dependency staging and fail-closed warning gate (harness-stubbed renderer)", () => {
  test("stages dimensions.scad, commits [70,40,5], invalidates cache on 70->75, detects dep tampering, and preserves head on failures", async () => {
    const ws = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-dep-e2e-"));
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-dep-out-"));
    try {
      await fs.writeFile(path.join(outside, "ext.scad"), "w = 99;\n");
      await fs.writeFile(
        path.join(ws, "plate.scad"),
        "include <dimensions.scad>\ncube([is_undef(w)?50:w,40,5]);\n",
      );
      await fs.writeFile(path.join(ws, "dimensions.scad"), "w=70;\n");

      const script = `
import { createAgentSCAD } from "@/sdk";
import { writeFileSync } from "node:fs";
import path from "node:path";
const ws = ${JSON.stringify(ws)};
const outside = ${JSON.stringify(outside)};
const cad = createAgentSCAD({ workspace: ws });

const must = (label: string, res: { result: unknown; errors: unknown[] }) => {
  if (!res.result) throw new Error(label + " failed: " + JSON.stringify(res.errors));
  return res.result as any;
};

// 1. Exact reproduction: NO expectedBbox constraint — must resolve dimensions.scad to [70,40,5]
const r1 = await cad.evalModel({
  sourcePath: "plate.scad",
  units: "mm",
  backend: "native",
  outputs: ["stl"],
  constraints: { requireWatertight: true, expectedComponentCount: 1 },
});
const rev1 = must("r1", r1).revisionId!;

// 2. Identical rerun hits verified cache
const r1Hit = await cad.evalModel({
  sourcePath: "plate.scad",
  units: "mm",
  backend: "native",
  outputs: ["stl"],
  constraints: { requireWatertight: true, expectedComponentCount: 1 },
});
must("r1Hit", r1Hit);

// 3. Edit dependency w=70 -> w=75: MUST invalidate cache and render [75,40,5]
writeFileSync(path.join(ws, "dimensions.scad"), "w=75;\\n");
const r2 = await cad.evalModel({
  sourcePath: "plate.scad",
  units: "mm",
  backend: "native",
  outputs: ["stl"],
  constraints: { requireWatertight: true, expectedComponentCount: 1 },
});
const rev2 = must("r2", r2).revisionId!;

// 4. Warning gate: exit 0 with fallback geometry and NO dimension constraint MUST FAIL and NOT commit
writeFileSync(path.join(ws, "warn-include.scad"), "EMIT_MISSING_INCLUDE_WARNING = 1;\\ncube([50,40,5]);\\n");
const rWarnInclude = await cad.evalModel({ sourcePath: "warn-include.scad", units: "mm", backend: "native", outputs: ["stl"] });
must("rWarnInclude", rWarnInclude);
writeFileSync(path.join(ws, "warn-module.scad"), "EMIT_UNKNOWN_MODULE_WARNING = 1;\\ncube([50,40,5]);\\n");
const rWarnModule = await cad.evalModel({ sourcePath: "warn-module.scad", units: "mm", backend: "native", outputs: ["stl"] });
must("rWarnModule", rWarnModule);
writeFileSync(path.join(ws, "warn-error.scad"), "EMIT_ERROR_ON_EXIT0 = 1;\\ncube([50,40,5]);\\n");
const rWarnError = await cad.evalModel({ sourcePath: "warn-error.scad", units: "mm", backend: "native", outputs: ["stl"] });
must("rWarnError", rWarnError);

// 5. Missing include/use, non-literal directive, and traversal escape fail BEFORE render
writeFileSync(path.join(ws, "missing.scad"), "include <does-not-exist.scad>\\ncube([50,40,5]);\\n");
const rMissing = await cad.evalModel({ sourcePath: "missing.scad", units: "mm", backend: "native", outputs: ["stl"] });
writeFileSync(path.join(ws, "dynamic.scad"), "include dims_var\\ncube([50,40,5]);\\n");
const rDynamic = await cad.evalModel({ sourcePath: "dynamic.scad", units: "mm", backend: "native", outputs: ["stl"] });
writeFileSync(path.join(ws, "escape.scad"), "include <" + path.join(outside, "ext.scad") + ">\\ncube([50,40,5]);\\n");
const rEscape = await cad.evalModel({ sourcePath: "escape.scad", units: "mm", backend: "native", outputs: ["stl"] });

// 6. Nested include/use across subdirectories (sub/plate.scad -> ../shared/dims.scad + lib/helpers.scad -> nested/t.scad)
const rNested = await cad.evalModel({ sourcePath: "sub/plate.scad", units: "mm", backend: "native", outputs: ["stl"] });
must("rNested", rNested);

// 7. Inline source referencing workspace-local dimensions.scad
const rInline = await cad.evalModel({ source: "include <dimensions.scad>\\ncube([is_undef(w)?50:w,40,5]);\\n", units: "mm", backend: "native", outputs: ["stl"], commit: false });
must("rInline", rInline);

const head = await cad.getModelEvidence({});
console.log(JSON.stringify({
  r1: { verdict: r1.result!.verdict, committed: r1.result!.committed, size: r1.result!.measurements?.bounds?.size, vol: r1.result!.measurements?.volumeMm3, rev1 },
  r1Hit: { cacheHit: r1Hit.result!.cacheHit, rev: r1Hit.result!.revisionId },
  r2: { verdict: r2.result!.verdict, committed: r2.result!.committed, cacheHit: r2.result!.cacheHit, size: r2.result!.measurements?.bounds?.size, vol: r2.result!.measurements?.volumeMm3, bboxDelta: r2.result!.delta.geometry.bboxDeltaMm, rev2 },
  rWarnInclude: { verdict: rWarnInclude.result!.verdict, committed: rWarnInclude.result!.committed, c001: rWarnInclude.evidence.find(e => e.id === "C001")?.status },
  rWarnModule: { verdict: rWarnModule.result!.verdict, committed: rWarnModule.result!.committed },
  rWarnError: { verdict: rWarnError.result!.verdict, committed: rWarnError.result!.committed },
  rMissing: { success: rMissing.success, code: rMissing.errors[0]?.code },
  rDynamic: { success: rDynamic.success, code: rDynamic.errors[0]?.code },
  rEscape: { success: rEscape.success, code: rEscape.errors[0]?.code },
  rNested: { verdict: rNested.result!.verdict, size: rNested.result!.measurements?.bounds?.size, rev: rNested.result!.revisionId },
  rInline: { verdict: rInline.result!.verdict, size: rInline.result!.measurements?.bounds?.size },
  headRev: head.result!.revisionId,
}));
`;
      await fs.mkdir(path.join(ws, "sub", "lib", "nested"), { recursive: true });
      await fs.mkdir(path.join(ws, "shared"), { recursive: true });
      await fs.writeFile(path.join(ws, "shared", "dims.scad"), "w=82;\n");
      await fs.writeFile(path.join(ws, "sub", "lib", "nested", "t.scad"), "t=9;\n");
      await fs.writeFile(path.join(ws, "sub", "lib", "helpers.scad"), "include <nested/t.scad>\nd=36;\n");
      await fs.writeFile(
        path.join(ws, "sub", "plate.scad"),
        "include <../shared/dims.scad>\nuse <lib/helpers.scad>\ncube([w,d,t]);\n",
      );

      const proc = spawnSync(process.execPath, ["-e", script], {
        cwd: path.resolve(import.meta.dir, "..", "..", "..", "..", ".."),
        encoding: "utf8",
        timeout: 30_000,
        env: {
          ...process.env,
          OPENSCAD_BIN: stubExe,
          AGENTSCAD_OPENSCAD_BACKEND: "native",
          AGENTSCAD_OPENSCAD_CSG_BACKEND: "manifold",
          AGENTSCAD_MESH_VALIDATOR_DIR: path.join(ws, "no-validator"),
        },
      });
      expect(proc.status, proc.stdout + "\n" + proc.stderr).toBe(0);
      const data = JSON.parse(proc.stdout.trim());

      expect(data.r1.verdict).toBe("PASS");
      expect(data.r1.committed).toBe(true);
      expect(data.r1.size).toEqual([70, 40, 5]);
      expect(data.r1.vol).toBeCloseTo(14000, 3);
      expect(data.r1Hit.cacheHit).toBe(true);
      expect(data.r1Hit.rev).toBe(data.r1.rev1);
      expect(data.r2.verdict).toBe("PASS");
      expect(data.r2.cacheHit).toBe(false);
      expect(data.r2.size).toEqual([75, 40, 5]);
      expect(data.r2.vol).toBeCloseTo(15000, 3);
      expect(data.r2.bboxDelta).toEqual([5, 0, 0]);
      expect(data.rWarnInclude).toEqual({ verdict: "FAIL", committed: false, c001: "FAIL" });
      expect(data.rWarnModule).toEqual({ verdict: "FAIL", committed: false });
      expect(data.rWarnError).toEqual({ verdict: "FAIL", committed: false });
      expect(data.rMissing).toEqual({ success: false, code: "COMPILE_FAILED" });
      expect(data.rDynamic).toEqual({ success: false, code: "INVALID_INPUT" });
      expect(data.rEscape).toEqual({ success: false, code: "PATH_OUTSIDE_WORKSPACE" });
      expect(data.rNested.verdict).toBe("PASS");
      expect(data.rNested.size).toEqual([82, 36, 9]);
      expect(data.rInline.verdict).toBe("PASS");
      expect(data.rInline.size).toEqual([75, 40, 5]);
      expect(data.headRev).toBe(data.rNested.rev);

      // Verify committed dependency snapshot integrity & tamper detection.
      expect((await verifyRevisionIntegrity(ws, data.r1.rev1)).ok).toBe(true);
      const depSnapshot = path.join(modelStateRoot(ws), "revisions", data.r1.rev1, "deps", "dimensions.scad");
      expect(await fs.readFile(depSnapshot, "utf8")).toBe("w=70;\n");
      await fs.writeFile(depSnapshot, "w=999;\n");
      const tampered = await verifyRevisionIntegrity(ws, data.r1.rev1);
      expect(tampered.ok).toBe(false);
      expect(tampered.errors.some((e) => e.includes("Dependency SHA-256 mismatch"))).toBe(true);

      // Verify strict WASM refusal for local include/use.
      const wasmRefused = await runOperation("model.eval", { sourcePath: "plate.scad", units: "mm", backend: "wasm" }, {
        workspace: ws,
        env: { AGENTSCAD_OPENSCAD_BACKEND: "wasm" },
      });
      expect(wasmRefused.success).toBe(false);
      expect(wasmRefused.errors[0]?.code).toBe("CAPABILITY_UNAVAILABLE");

      // Direct unit check on WASM local include refusal.
      await expect(resolveScadDependencies(
        "include <dimensions.scad>\ncube(1);",
        path.join(ws, "plate.scad"),
        ws,
        { strict: true, backend: "wasm" },
      )).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    } finally {
      await Promise.all([
        fs.rm(ws, { recursive: true, force: true }),
        fs.rm(outside, { recursive: true, force: true }),
      ]);
    }
  }, 40_000);
});
