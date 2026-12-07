import { expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { csgBackendArgs, resolveCsgBackend } from "../openscad-backend";

test("an unset env keeps the historical invocation", () => {
  expect(resolveCsgBackend({})).toBe("default");
  expect(resolveCsgBackend({ AGENTSCAD_OPENSCAD_CSG_BACKEND: "  " })).toBe("default");
  expect(csgBackendArgs("default")).toEqual([]);
});

test("parses the explicit backend selectors", () => {
  expect(resolveCsgBackend({ AGENTSCAD_OPENSCAD_CSG_BACKEND: "auto" })).toBe("auto");
  expect(resolveCsgBackend({ AGENTSCAD_OPENSCAD_CSG_BACKEND: "CGAL" })).toBe("cgal");
  expect(resolveCsgBackend({ AGENTSCAD_OPENSCAD_CSG_BACKEND: "Manifold" })).toBe("manifold");
  expect(csgBackendArgs("cgal")).toEqual(["--backend=CGAL"]);
  expect(csgBackendArgs("manifold")).toEqual(["--backend=Manifold"]);
  expect(csgBackendArgs("auto")).toEqual(["--backend=Manifold"]);
});

test("rejects an unknown selector instead of silently using a backend", () => {
  expect(() => resolveCsgBackend({ AGENTSCAD_OPENSCAD_CSG_BACKEND: "fast" })).toThrow(
    'AGENTSCAD_OPENSCAD_CSG_BACKEND must be "auto", "cgal" or "manifold"',
  );
});

test("the native renderer passes the selected backend and never guesses one for auto unless the binary advertises it", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agentscad-csg-test-"));
  try {
    const bin = path.join(dir, "fake-openscad");
    const calls = path.join(dir, "calls.ndjson");
    await writeFile(
      bin,
      `#!${process.execPath}
import { appendFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n");
if (args.includes("--help")) {
  console.log("--backend arg 3D rendering backend to use: 'CGAL' or 'Manifold'");
  process.exit(0);
}
if (!args.includes("binstl")) process.exit(2);
const output = args[args.indexOf("-o") + 1];
const stl = Buffer.alloc(134);
stl.writeUInt32LE(1, 80);
stl.writeFloatLE(1, 108);
stl.writeFloatLE(1, 124);
writeFileSync(output, stl);
`,
    );
    await chmod(bin, 0o755);

    const renderer = path.resolve("src/lib/tools/scad-renderer.ts");
    const script = path.join(dir, "run.ts");
    await writeFile(
      script,
      `import { writeFile } from "node:fs/promises";
import { renderNativeStl } from ${JSON.stringify(renderer)};
const dir = ${JSON.stringify(dir)};
await writeFile(dir + "/source.scad", "cube(10);");
await renderNativeStl(dir + "/source.scad", dir + "/out.stl");
`,
    );

    const run = (backend?: string) => {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        OPENSCAD_BIN: bin,
        AGENTSCAD_OPENSCAD_BACKEND: "native",
      };
      if (backend === undefined) delete env.AGENTSCAD_OPENSCAD_CSG_BACKEND;
      else env.AGENTSCAD_OPENSCAD_CSG_BACKEND = backend;
      const result = spawnSync(process.execPath, [script], { encoding: "utf8", timeout: 15000, env });
      expect(result.status, result.stderr).toBe(0);
      return readFile(calls, "utf8").then((text) =>
        text.trim().split("\n").map((line) => JSON.parse(line) as string[]),
      );
    };

    await writeFile(calls, "");
    const defaultCalls = await run();
    expect(defaultCalls).toHaveLength(1);
    expect(defaultCalls[0]).not.toContain("--backend=CGAL");
    expect(defaultCalls[0]).not.toContain("--backend=Manifold");

    await writeFile(calls, "");
    const manifoldCalls = await run("manifold");
    expect(manifoldCalls).toHaveLength(1);
    expect(manifoldCalls[0]).toContain("--backend=Manifold");

    await writeFile(calls, "");
    const autoCalls = await run("auto");
    expect(autoCalls).toHaveLength(2);
    expect(autoCalls[0]).toContain("--help");
    expect(autoCalls[1]).toContain("--backend=Manifold");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 20000);
