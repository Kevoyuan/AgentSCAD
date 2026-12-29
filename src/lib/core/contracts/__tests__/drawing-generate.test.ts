import { expect, test } from "bun:test";
import { OPERATION_SCOPES } from "../../auth/scopes";
import { drawingGenerationSpecV1, drawingGenerateInput, jsonSchemaForOperation, OPERATIONS } from "..";

const spec = {
  schemaVersion: "drawing-spec/1", unit: "mm", sourceSha256: "a".repeat(64), sheet: { size: "A4" },
  projectionConvention: "first-angle", frontViewDirection: [0, -2, 0], upDirection: [0, 0, 1],
  requestedViews: ["top", "front"], scale: "auto",
};

test("drawing generation is local, offline and strict", () => {
  expect(OPERATIONS["drawing.generate"]).toMatchObject({
    interfaces: { cli: true, sdk: true, http: false, mcp: false }, requiresLLM: false, requiresNetwork: false,
  });
  expect(OPERATION_SCOPES["drawing.generate"]).toEqual(["cad:read", "cad:write"]);
  expect(jsonSchemaForOperation("drawing.generate")).toHaveProperty("properties.spec");
  expect(drawingGenerationSpecV1.parse(spec)).toMatchObject({
    sheet: { orientation: "landscape" }, selectedFeatures: [], includeHiddenLines: true,
    allowDiscretizedFallback: false, formats: ["svg"],
  });
  const base = { path: "part.stp", outputDirectory: "new" };
  expect(drawingGenerateInput.safeParse({ ...base, spec }).success).toBe(true);
  expect(drawingGenerateInput.safeParse({ ...base, specPath: "file.json" }).success).toBe(true);
  for (const fields of [{}, { spec, specPath: "file.json" }, { spec, overwrite: true },
    { spec, path: "part.stl" }, { specPath: "file.txt" }]) {
    expect(drawingGenerateInput.safeParse({ ...base, ...fields }).success).toBe(false);
  }
});

test("rejects ambiguous axes, fabricated metadata, unimplemented features and formats", () => {
  for (const fields of [
    { frontViewDirection: [0, 0, 0] }, { upDirection: [0, 1e-7, 0] }, { upDirection: [0, 2e-8, 1] },
    { upDirection: [Infinity, 0, 0] }, { frontViewDirection: [0, 0, 1] }, { unit: "in" },
    { selectedFeatures: ["bore"] }, { dimensions: [] }, { formats: ["pdf"] }, { formats: ["svg", "dxf"] },
    { metadata: { finish: "satin" } }, { metadata: { title: "title\u0000" } }, { metadata: { notes: "n".repeat(500) } },
    { requestedViews: ["iso"] }, { requestedViews: ["front", "front"] }, { scale: { numerator: 1, denominator: 0 } },
    { sourceSha256: "A".repeat(64) }, { sheet: { size: "A4", margin: 0 } },
  ]) {
    expect(drawingGenerationSpecV1.safeParse({ ...spec, ...fields }).success).toBe(false);
  }
  expect(drawingGenerationSpecV1.safeParse({ ...spec, upDirection: [0, 1e-8, 1] }).success).toBe(true);
});
