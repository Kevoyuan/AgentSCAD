import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { renderStlReviewViews } from "@/lib/tools/stl-review-views";

const [input, output, ...extra] = process.argv.slice(2);
if (!input || !output || extra.length) {
  console.error("Usage: bun scripts/eval/render-review-views.ts input.stl new-output-directory");
  process.exit(2);
}
try {
  const { views, ...manifest } = await renderStlReviewViews(await readFile(input));
  await mkdir(output);
  const entries: Array<Omit<(typeof views)[number], "png"> & { file: string }> = [];
  for (const { png, ...view } of views) {
    const file = `${view.id}.png`;
    await writeFile(path.join(output, file), png, { flag: "wx" });
    entries.push({ ...view, file });
  }
  await writeFile(path.join(output, "manifest.json"), JSON.stringify({ ...manifest, views: entries }, null, 2) + "\n", { flag: "wx" });
  console.log(`Rendered ${entries.length} fixed review views in ${output}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
