import { describe, test } from "bun:test";
import { assertAssemblySourcePreserved } from "../assembly-preservation";
import { expectProperty, integer, pick, runProperty, text } from "@/lib/testing/property";

const POSE = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function spec() {
  return {
    schemaVersion: 1,
    units: "mm",
    coordinateSystem: "right-handed",
    parts: [{ id: "base", name: "Base", selector: "base", source: "generated", material: null }],
    instances: [{ id: "base1", partId: "base", subassemblyId: null, transform: POSE }],
    subassemblies: [],
    groundedInstanceId: "base1",
    connections: [],
    motions: [],
    operations: [],
    manufacturing: null,
    assumptions: [],
    unknowns: [],
  };
}

function source(value: unknown, code: string): string {
  return `/* AGENTSCAD_ASSEMBLY_V1\n${JSON.stringify(value)}\nEND_AGENTSCAD_ASSEMBLY */\n${code}`;
}

describe("assembly preservation properties", () => {
  test("an unchanged declaration is accepted with arbitrary geometry edits", () => {
    runProperty("unchanged declaration", 300, (rng) => {
      const declaration = spec();
      const before = source(declaration, `size = ${integer(rng, 1, 10)};`);
      const after = source(declaration, `size = ${integer(rng, 11, 20)};\n${text(rng, integer(rng, 0, 20))}`);
      return { before, after };
    }, ({ before, after }) => {
      assertAssemblySourcePreserved({ originalSource: before, proposedSource: after, originalRequest: "make a part" });
    });
  });

  test("removing or mutating a declared part, instance or transform is rejected", () => {
    runProperty("assembly mutation", 400, (rng) => {
      const declaration = spec();
      const before = source(declaration, "module generated_part() { cube(1); }\ngenerated_part();");
      const mutation = pick(rng, ["removePart", "removeInstance", "changeTransform", "removeGrounded"] as const);
      const candidate = structuredClone(declaration) as ReturnType<typeof spec>;
      if (mutation === "removePart") candidate.parts = [];
      if (mutation === "removeInstance") candidate.instances = [];
      if (mutation === "changeTransform") {
        candidate.instances[0]!.transform = [1, 0, 0, integer(rng, 1, 5), 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
      }
      if (mutation === "removeGrounded") candidate.groundedInstanceId = "missing-instance";
      return { before, after: source(candidate, "module generated_part() { cube(2); }\ngenerated_part();") };
    }, ({ before, after }) => {
      let failed = false;
      try {
        assertAssemblySourcePreserved({ originalSource: before, proposedSource: after, originalRequest: "make a part" });
      } catch {
        failed = true;
      }
      expectProperty(failed, "a mutated assembly declaration must be rejected");
    });
  });

  test("a source without a valid declaration has no assembly-preservation obligation", () => {
    runProperty("no declaration", 200, (rng) => ({
      before: `size = ${integer(rng, 1, 10)};\n${text(rng, integer(rng, 0, 20))}`,
      after: `size = ${integer(rng, 11, 20)};\n${text(rng, integer(rng, 0, 20))}`,
    }), ({ before, after }) => {
      assertAssemblySourcePreserved({ originalSource: before, proposedSource: after, originalRequest: "make a part" });
    });
  });
});
