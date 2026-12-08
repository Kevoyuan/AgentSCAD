import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getManagedMeshValidatorPath } from "@/lib/mesh-validator";

const overridePython = process.env.AGENTSCAD_MESH_VALIDATOR_PYTHON;
const candidatePython =
  overridePython ||
  (existsSync(getManagedMeshValidatorPath()) ? getManagedMeshValidatorPath() : "python3");

const hasDeps =
  spawnSync(candidatePython, ["-c", "import trimesh, numpy, scipy, rtree, networkx"], {
    encoding: "utf8",
  }).status === 0;

const describeValidator = hasDeps ? describe : describe.skip;

describeValidator("mesh-validator persistent daemon", () => {
  test("reuses one Python worker across multiple validations, matches one-shot mode and exits cleanly", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "agentscad-mv-daemon-"));
    try {
      const setup = spawnSync(
        candidatePython,
        [
          "-c",
          `
import sys, trimesh
from pathlib import Path
root = Path(sys.argv[1])
trimesh.creation.box(extents=[20, 20, 4]).export(root / "a.stl")
trimesh.creation.annulus(r_min=3, r_max=10, height=0.8).export(root / "b.stl")
`,
          dir,
        ],
        { encoding: "utf8" },
      );
      expect(setup.status, setup.stderr).toBe(0);

      const script = `
import { clearValidationCache, validateStl } from "./src/lib/mesh-validator";
const a1 = await validateStl(process.env.DIR + "/a.stl");
clearValidationCache();
const b1 = await validateStl(process.env.DIR + "/b.stl");
console.log("OUT:" + JSON.stringify({ a1, b1 }));
`;

      const daemonRun = spawnSync(process.execPath, ["-e", script], {
        encoding: "utf8",
        timeout: 10_000,
        env: {
          ...process.env,
          AGENTSCAD_MESH_VALIDATOR_PYTHON: candidatePython,
          DIR: dir,
        },
      });
      expect(daemonRun.status, daemonRun.stderr).toBe(0);
      const daemonLine = daemonRun.stdout.split("\n").find((l) => l.startsWith("OUT:"));
      expect(daemonLine).toBeTruthy();

      const oneShotRun = spawnSync(process.execPath, ["-e", script], {
        encoding: "utf8",
        timeout: 10_000,
        env: {
          ...process.env,
          AGENTSCAD_MESH_VALIDATOR_PYTHON: candidatePython,
          AGENTSCAD_MESH_VALIDATOR_DAEMON: "0",
          DIR: dir,
        },
      });
      expect(oneShotRun.status, oneShotRun.stderr).toBe(0);
      const oneShotLine = oneShotRun.stdout.split("\n").find((l) => l.startsWith("OUT:"));
      expect(oneShotLine).toBeTruthy();

      expect(JSON.parse(daemonLine!.slice(4))).toEqual(JSON.parse(oneShotLine!.slice(4)));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 25_000);
});
