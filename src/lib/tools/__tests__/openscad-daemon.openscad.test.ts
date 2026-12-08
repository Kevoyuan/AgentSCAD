import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { meshBounds, readBinaryStl } from "@/lib/geometry/stl-mesh";
import {
  resetOpenScadDaemonRuntimeForTests,
  shouldUseOpenScadDaemon,
} from "@/lib/tools/openscad-daemon-runtime";
import { renderNativeStl, validateGeneratedScadSource } from "@/lib/tools/scad-renderer";

const describeDaemon = shouldUseOpenScadDaemon(process.env) ? describe : describe.skip;

afterAll(() => {
  resetOpenScadDaemonRuntimeForTests();
});

describeDaemon("openscad-daemon integration", () => {
  test("renders inline validation, -D definitions without bleed, and bundled libraries", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-daemon-test-"));
    try {
      await validateGeneratedScadSource("cube([4, 5, 6]);");

      const scadPath = path.join(dir, "box.scad");
      await fs.writeFile(scadPath, "h = 2;\ncube([3, 3, h]);\n", "utf8");

      const stl4 = path.join(dir, "box4.stl");
      await renderNativeStl(scadPath, stl4, { h: 4 });
      expect(meshBounds(readBinaryStl(await fs.readFile(stl4)))).toEqual({
        min: [0, 0, 0],
        max: [3, 3, 4],
      });

      const stl9 = path.join(dir, "box9.stl");
      await renderNativeStl(scadPath, stl9, { h: 9 });
      expect(meshBounds(readBinaryStl(await fs.readFile(stl9)))).toEqual({
        min: [0, 0, 0],
        max: [3, 3, 9],
      });

      // Next render with no -D override must NOT inherit h=9.
      const stlDefault = path.join(dir, "box-default.stl");
      await renderNativeStl(scadPath, stlDefault);
      expect(meshBounds(readBinaryStl(await fs.readFile(stlDefault)))).toEqual({
        min: [0, 0, 0],
        max: [3, 3, 2],
      });

      // Bundled library lookup via OPENSCADPATH.
      const libScad = path.join(dir, "std-check.scad");
      const libStl = path.join(dir, "std-check.stl");
      await fs.writeFile(
        libScad,
        "use <agentscad_std.scad>\nlinear_extrude(2) square(4);\n",
        "utf8",
      );
      await renderNativeStl(libScad, libStl);
      expect(meshBounds(readBinaryStl(await fs.readFile(libStl)))).toEqual({
        min: [0, 0, 0],
        max: [4, 4, 2],
      });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("surfaces syntax and empty-object diagnostics and recovers cleanly", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-daemon-err-"));
    try {
      await expect(validateGeneratedScadSource("cube(;")).rejects.toThrow(/syntax error/i);
      await expect(
        validateGeneratedScadSource("difference() { cube(1); cube(2); }"),
      ).rejects.toThrow(/empty/i);

      const okScad = path.join(dir, "ok.scad");
      const okStl = path.join(dir, "ok.stl");
      await fs.writeFile(okScad, "cube(7);\n", "utf8");
      await renderNativeStl(okScad, okStl);
      expect(meshBounds(readBinaryStl(await fs.readFile(okStl)))).toEqual({
        min: [0, 0, 0],
        max: [7, 7, 7],
      });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("recycles daemon workers across concurrent queues and handles AbortSignal cancellation", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-daemon-pool-"));
    const prevMaxJobs = process.env.AGENTSCAD_OPENSCAD_DAEMON_MAX_JOBS;
    const prevConc = process.env.AGENTSCAD_OPENSCAD_DAEMON_CONCURRENCY;
    resetOpenScadDaemonRuntimeForTests();
    process.env.AGENTSCAD_OPENSCAD_DAEMON_MAX_JOBS = "2";
    process.env.AGENTSCAD_OPENSCAD_DAEMON_CONCURRENCY = "2";
    try {
      const scadPath = path.join(dir, "param.scad");
      await fs.writeFile(scadPath, "s = 1;\ncube([s, s, s]);\n", "utf8");

      const sizes = [2, 3, 4, 5, 6, 7, 8, 9];
      await Promise.all(
        sizes.map((s) => renderNativeStl(scadPath, path.join(dir, `out-${s}.stl`), { s })),
      );
      for (const s of sizes) {
        const bounds = meshBounds(readBinaryStl(await fs.readFile(path.join(dir, `out-${s}.stl`))));
        expect(bounds).toEqual({ min: [0, 0, 0], max: [s, s, s] });
      }

      const controller = new AbortController();
      controller.abort(new Error("user cancelled daemon job"));
      await expect(
        renderNativeStl(scadPath, path.join(dir, "aborted.stl"), undefined, {
          signal: controller.signal,
        }),
      ).rejects.toThrow("user cancelled daemon job");

      const postAbort = path.join(dir, "after-abort.stl");
      await renderNativeStl(scadPath, postAbort, { s: 11 });
      expect(meshBounds(readBinaryStl(await fs.readFile(postAbort)))).toEqual({
        min: [0, 0, 0],
        max: [11, 11, 11],
      });
    } finally {
      resetOpenScadDaemonRuntimeForTests();
      if (prevMaxJobs === undefined) delete process.env.AGENTSCAD_OPENSCAD_DAEMON_MAX_JOBS;
      else process.env.AGENTSCAD_OPENSCAD_DAEMON_MAX_JOBS = prevMaxJobs;
      if (prevConc === undefined) delete process.env.AGENTSCAD_OPENSCAD_DAEMON_CONCURRENCY;
      else process.env.AGENTSCAD_OPENSCAD_DAEMON_CONCURRENCY = prevConc;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
