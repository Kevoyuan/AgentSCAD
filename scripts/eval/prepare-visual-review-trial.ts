import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { renderStl } from "@/lib/tools/scad-renderer";
import { usesOpenScadWasm } from "@/lib/tools/openscad-backend";
import { renderStlReviewViews, STL_REVIEW_RENDERER_VERSION } from "@/lib/tools/stl-review-views";
import { sha256Hex } from "@/lib/canonical-json";
import { measureVisualFixtureProbes, VISUAL_FIXTURES, type VisualPacket } from "./visual-review-packet";

const [output, ...extra] = process.argv.slice(2);
if (!output || extra.length) {
  console.error("Usage: bun scripts/eval/prepare-visual-review-trial.ts new-packet-directory");
  process.exit(2);
}
try {
  await mkdir(output);
  const cases: VisualPacket["cases"] = [];
  for (const fixture of VISUAL_FIXTURES) {
    const source = await readFile(path.join(import.meta.dir, "visual-fixtures", fixture.source));
    const directory = path.join(output, fixture.id);
    await mkdir(directory);
    const scad = path.join(directory, "model.scad");
    const stl = path.join(directory, "model.stl");
    await writeFile(scad, source, { flag: "wx" });
    await renderStl(scad, stl, { variant: fixture.variant });
    const bytes = await readFile(stl);
    const probes = measureVisualFixtureProbes(fixture, bytes);
    const rendered = await renderStlReviewViews(bytes);
    for (const view of rendered.views) {
      await writeFile(path.join(directory, `${view.id}.png`), view.png, { flag: "wx" });
    }
    cases.push({
      id: fixture.id, variant: fixture.variant, sourceSha256: sha256Hex(source), stlSha256: rendered.inputStlSha256,
      probes, views: rendered.views.map(view => ({ id: view.id, sha256: view.pngSha256 })),
    });
  }
  const packet: VisualPacket = {
    schemaVersion: 2, rendererVersion: STL_REVIEW_RENDERER_VERSION,
    openScadBackend: usesOpenScadWasm() ? "wasm" : "native", cases,
  };
  await writeFile(path.join(output, "packet.json"), JSON.stringify(packet, null, 2) + "\n", { flag: "wx" });
  console.log(`Prepared ${cases.length} visual trial fixtures in ${output}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : "Visual preparation failed.");
  process.exitCode = 1;
}
