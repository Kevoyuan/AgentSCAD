import { describe, test } from "bun:test";
import path from "node:path";
import { partPath, validateBundleShape } from "./verify-bundle";
import { expectProperty, integer, pick, runProperty, text } from "@/lib/testing/property";

describe("verifier bundle input properties", () => {
  test("valid envelopes are accepted and raw specs are wrapped without a parts map", () => {
    runProperty("valid bundle", 300, (rng) => {
      const parts = Object.fromEntries(
        Array.from({ length: integer(rng, 0, 4) }, (_, index) => [`part_${index}`, `${text(rng, integer(rng, 1, 8))}.stl`]),
      );
      return {
        bundle: {
          schemaVersion: "agentscad.verify.v1",
          spec: { parts: [], instances: [] },
          parts,
          source: rng() < 0.5 ? "cube(1);" : undefined,
        },
        rawSpec: {
          schemaVersion: 1,
          parts: [{ id: "base", source: "generated" }],
          instances: [{ id: "base1", partId: "base", transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] }],
        },
      };
    }, ({ bundle, rawSpec }) => {
      const accepted = validateBundleShape(bundle);
      expectProperty(accepted.schemaVersion === "agentscad.verify.v1", "schema version must be retained");
      expectProperty(JSON.stringify(accepted.parts) === JSON.stringify(bundle.parts), "parts map must be retained");
      const wrapped = validateBundleShape(rawSpec);
      expectProperty(JSON.stringify(wrapped.spec) === JSON.stringify(rawSpec), "raw spec must be wrapped as spec");
      expectProperty(JSON.stringify(wrapped.parts) === "{}", "raw spec gets an empty parts map");
    });
  });

  test("conflicting or malformed envelope fields are rejected", () => {
    runProperty("malformed bundle", 500, (rng) => {
      const kind = pick(rng, ["schema", "sourceConflict", "partsShape", "partsValues", "specMissing"] as const);
      const base = {
        schemaVersion: "agentscad.verify.v1",
        spec: { parts: [], instances: [] },
        parts: { base: "base.stl" },
        source: "cube(1);",
      };
      if (kind === "schema") return { ...base, schemaVersion: pick(rng, ["v2", 1, null, "agentscad.verify.v2"]) };
      if (kind === "sourceConflict") return { ...base, sourceFile: "model.scad" };
      if (kind === "partsShape") return { ...base, parts: pick(rng, [[], "base.stl", 42, null]) };
      if (kind === "partsValues") return { ...base, parts: { base: pick(rng, [42, null, ["x"]]) } };
      return { ...base, spec: pick(rng, [null, [], "spec", 42]) };
    }, (bundle) => {
      let failed = false;
      try {
        validateBundleShape(bundle);
      } catch {
        failed = true;
      }
      expectProperty(failed, "malformed envelope must be rejected before any file is read");
    });
  });

  test("part paths resolve under the declared base or fail closed", () => {
    runProperty("part path resolution", 300, (rng) => {
      const baseDir = "/tmp/bundle";
      const partsDir = pick(rng, [null, "/tmp/parts"] as const);
      const declared = pick(rng, [undefined, `${text(rng, integer(rng, 1, 8))}.stl`]);
      return { baseDir, partsDir, declared };
    }, ({ baseDir, partsDir, declared }) => {
      const bundle = declared ? { parts: { base: declared } } : {};
      if (declared) {
        const resolved = partPath("base", bundle, baseDir, partsDir);
        expectProperty(
          resolved === path.resolve(partsDir ?? baseDir, declared),
          "declared path must resolve under the selected base",
        );
      } else if (partsDir) {
        expectProperty(partPath("base", bundle, baseDir, partsDir) === path.resolve(partsDir, "base.stl"), "parts-dir fallback");
      } else {
        let failed = false;
        try {
          partPath("base", bundle, baseDir, null);
        } catch {
          failed = true;
        }
        expectProperty(failed, "missing path without a parts dir must fail closed");
      }
    });
  });
});
