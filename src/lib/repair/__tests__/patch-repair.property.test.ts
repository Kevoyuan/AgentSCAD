import { describe, test } from "bun:test";
import {
  applyScadPatch,
  parseScadPatch,
  shouldTryPatchRepair,
} from "../patch-repair";
import type { RepairInput } from "../repair-controller";
import { expectProperty, integer, pick, runProperty } from "@/lib/testing/property";

function generateSource(rng: () => number): { source: string; lines: string[] } {
  const count = integer(rng, 3, 24);
  const lines = Array.from({ length: count }, (_, index) => `var_${index} = ${integer(rng, 0, 999)};`);
  return { source: lines.join("\n"), lines };
}

function repairInput(source: string, overrides: Partial<RepairInput> = {}): RepairInput {
  return {
    originalRequest: "make a test part",
    partFamily: "unknown",
    currentScadCode: source,
    validationResults: [],
    ...overrides,
  };
}

describe("minimal patch repair properties", () => {
  test("a unique anchor replaces exactly its span and leaves the rest unchanged", () => {
    runProperty("unique patch", 500, (rng) => {
      const { source, lines } = generateSource(rng);
      const index = integer(rng, 0, lines.length - 1);
      const find = lines[index]!;
      const replace = `var_${index} = ${integer(rng, 1000, 9999)};`;
      return { source, find, replace };
    }, ({ source, find, replace }) => {
      const patch = parseScadPatch(JSON.stringify({ summary: "test", edits: [{ find, replace }] }), source);
      const patched = applyScadPatch(source, patch);
      const expected = source.slice(0, source.indexOf(find)) + replace + source.slice(source.indexOf(find) + find.length);
      expectProperty(patched === expected, "patch must change only the anchored span");
      expectProperty(patched.includes(replace), "replacement must be present");
      if (find !== replace) expectProperty(!patched.includes(find), "old anchor must be gone after replacement");
    });
  });

  test("missing and duplicate anchors are rejected", () => {
    runProperty("bad anchors", 300, (rng) => {
      const { source, lines } = generateSource(rng);
      const find = lines[integer(rng, 0, lines.length - 1)]!;
      return { source, find, duplicate: `${source}\n${find}`, missing: "definitely_missing_anchor" };
    }, ({ source, find, duplicate, missing }) => {
      let missingFailed = false;
      try {
        parseScadPatch(JSON.stringify({ edits: [{ find: missing, replace: "x" }] }), source);
      } catch {
        missingFailed = true;
      }
      expectProperty(missingFailed, "missing anchor must be rejected");

      let duplicateFailed = false;
      try {
        parseScadPatch(JSON.stringify({ edits: [{ find, replace: "replacement" }] }), duplicate);
      } catch {
        duplicateFailed = true;
      }
      expectProperty(duplicateFailed, "duplicate anchor must be rejected");
    });
  });

  test("assembly declaration anchors are rejected and multi-edit patches stay local", () => {
    runProperty("declaration and multi-edit", 300, (rng) => {
      const { source, lines } = generateSource(rng);
      const first = integer(rng, 0, lines.length - 1);
      const second = (first + 1 + integer(rng, 0, lines.length - 2)) % lines.length;
      return {
        source,
        lines,
        first,
        second,
        withDeclaration: `/* AGENTSCAD_ASSEMBLY_V1\n{"parts":[]}\nEND_AGENTSCAD_ASSEMBLY */\n${source}`,
        replacements: [
          `var_${first} = ${integer(rng, 1000, 1999)};`,
          `var_${second} = ${integer(rng, 2000, 2999)};`,
        ],
      };
    }, ({ source, lines, first, second, withDeclaration, replacements }) => {
      let declarationFailed = false;
      try {
        parseScadPatch(JSON.stringify({ edits: [{ find: "AGENTSCAD_ASSEMBLY_V1", replace: "NOPE" }] }), withDeclaration);
      } catch {
        declarationFailed = true;
      }
      expectProperty(declarationFailed, "assembly declaration anchor must be rejected");

      const edits = [
        { find: lines[first]!, replace: replacements[0]! },
        { find: lines[second]!, replace: replacements[1]! },
      ];
      const patch = parseScadPatch(JSON.stringify({ edits }), source);
      const patched = applyScadPatch(source, patch);
      for (const edit of edits) expectProperty(patched.includes(edit.replace), "each replacement must be present");
      expectProperty(patched.split("\n").length === source.split("\n").length, "line count is unchanged when replacing whole lines");
    });
  });

  test("patch selection follows the size policy and visual feedback lowers the threshold", () => {
    runProperty("patch selection", 400, (rng) => ({
      length: integer(rng, 0, 12_000),
      mode: pick(rng, ["patch", "full", undefined] as const),
      strategy: pick(rng, ["compile", "simplify", undefined] as const),
      visual: rng() < 0.5,
    }), ({ length, mode, strategy, visual }) => {
      const source = "x".repeat(length);
      const visualFeedback = visual ? { role: "user" as const, content: "visual feedback" } : undefined;
      const should = shouldTryPatchRepair(repairInput(source, {
        repairMode: mode,
        repairStrategy: strategy,
        visualFeedback,
      }));
      const expected = mode !== "full" && strategy !== "simplify" && (visual || length >= 4_000);
      expectProperty(should === expected, "patch selection must match the budget/visual policy");
    });
  });

  test("direct patch application re-checks edit and size limits", () => {
    runProperty("direct patch limits", 300, (rng) => {
      const lines = Array.from({ length: 30 }, (_, index) => `anchor_${index} = ${index};`);
      const source = lines.join("\n");
      const editCount = integer(rng, 0, 30);
      const replacementLength = integer(rng, 0, 90_000);
      return {
        source,
        lines,
        editCount,
        replacementLength,
      };
    }, ({ source, lines, editCount, replacementLength }) => {
      const edits = Array.from({ length: editCount }, (_, index) => ({
        find: lines[index]!,
        replace: "x".repeat(replacementLength),
      }));
      const patch = { summary: "generated", edits };
      const totalReplacement = edits.reduce((sum, edit) => sum + edit.replace.length, 0);
      const oversized = edits.length > 24
        || edits.some((edit) => edit.replace.length > 40_000)
        || totalReplacement > 80_000;
      let failed = false;
      try {
        applyScadPatch(source, patch);
      } catch {
        failed = true;
      }
      expectProperty(failed === (oversized || edits.length === 0), "applyScadPatch must enforce the same limits as parse");
    });
  });

  test("overlapping anchors are rejected", () => {
    runProperty("overlap rejection", 200, (rng) => {
      const word = `abcdefghij_${integer(rng, 0, 9)}`;
      const first = word.slice(0, 6);
      const second = word.slice(1, 7);
      return { source: `${word}\n`, first, second };
    }, ({ source, first, second }) => {
      let failed = false;
      try {
        applyScadPatch(source, {
          summary: "overlap",
          edits: [
            { find: first, replace: `${first}!` },
            { find: second, replace: `${second}!` },
          ],
        });
      } catch {
        failed = true;
      }
      expectProperty(failed, "overlapping original-source spans must be rejected");
    });
  });

  test("empty edits are rejected rather than silently succeeding", () => {
    runProperty("empty patch", 100, (rng) => ({ source: `value = ${integer(rng, 0, 10)};` }), ({ source }) => {
      let failed = false;
      try {
        parseScadPatch(JSON.stringify({ summary: "noop", edits: [] }), source);
      } catch {
        failed = true;
      }
      expectProperty(failed, "an empty edits array must not be a successful patch");
    });
  });
});
