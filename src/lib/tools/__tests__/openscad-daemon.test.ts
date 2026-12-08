import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  resolveOpenScadDaemonConcurrency,
  resolveOpenScadDaemonMaxJobs,
  shouldUseOpenScadDaemon,
} from "@/lib/tools/openscad-daemon-runtime";

const envWith = (vars: Record<string, string>): NodeJS.ProcessEnv => ({
  NODE_ENV: "test",
  ...vars,
});

describe("openscad-daemon guardrails", () => {
  test("shouldUseOpenScadDaemon disables daemon on overrides, WASM, ephemeral runtimes, and missing binary", async () => {
    expect(shouldUseOpenScadDaemon(envWith({ OPENSCAD_BIN: "/fake/openscad" }))).toBe(false);
    expect(shouldUseOpenScadDaemon(envWith({ VERCEL: "1" }))).toBe(false);
    expect(shouldUseOpenScadDaemon(envWith({ AWS_LAMBDA_FUNCTION_NAME: "fn" }))).toBe(false);
    expect(shouldUseOpenScadDaemon(envWith({ AGENTSCAD_OPENSCAD_BACKEND: "wasm" }))).toBe(false);
    expect(shouldUseOpenScadDaemon(envWith({ AGENTSCAD_OPENSCAD_DAEMON: "0" }))).toBe(false);
    expect(
      shouldUseOpenScadDaemon(
        envWith({ AGENTSCAD_OPENSCAD_DAEMON_BIN: "/tmp/nonexistent-openscad-daemon-xyz" }),
      ),
    ).toBe(false);

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-daemon-bin-"));
    try {
      const fakeBin = path.join(dir, "openscad-daemon");
      await fs.writeFile(fakeBin, "#!/bin/sh\nexit 0\n", "utf8");
      await fs.chmod(fakeBin, 0o755);

      expect(
        shouldUseOpenScadDaemon(envWith({ AGENTSCAD_OPENSCAD_DAEMON_BIN: fakeBin })),
      ).toBe(true);
      expect(
        shouldUseOpenScadDaemon(
          envWith({
            AGENTSCAD_OPENSCAD_DAEMON_BIN: fakeBin,
            AGENTSCAD_OPENSCAD_BACKEND: "native",
          }),
        ),
      ).toBe(true);
      expect(
        shouldUseOpenScadDaemon(
          envWith({
            AGENTSCAD_OPENSCAD_DAEMON_BIN: fakeBin,
            AGENTSCAD_OPENSCAD_DAEMON: "0",
          }),
        ),
      ).toBe(false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("resolveOpenScadDaemonConcurrency and resolveOpenScadDaemonMaxJobs validate env bounds", () => {
    expect(resolveOpenScadDaemonConcurrency(envWith({}))).toBeGreaterThanOrEqual(2);
    expect(
      resolveOpenScadDaemonConcurrency(envWith({ AGENTSCAD_OPENSCAD_DAEMON_CONCURRENCY: "4" })),
    ).toBe(4);
    expect(
      resolveOpenScadDaemonConcurrency(envWith({ AGENTSCAD_RENDER_CONCURRENCY: "3" })),
    ).toBe(3);
    for (const bad of ["0", "17", "1.5", "fast"]) {
      expect(() =>
        resolveOpenScadDaemonConcurrency(envWith({ AGENTSCAD_OPENSCAD_DAEMON_CONCURRENCY: bad })),
      ).toThrow(/AGENTSCAD_OPENSCAD_DAEMON_CONCURRENCY/);
    }

    expect(resolveOpenScadDaemonMaxJobs(envWith({}))).toBe(256);
    expect(resolveOpenScadDaemonMaxJobs(envWith({ AGENTSCAD_OPENSCAD_DAEMON_MAX_JOBS: "10" }))).toBe(
      10,
    );
    for (const bad of ["0", "5001", "2.5", "abc"]) {
      expect(() =>
        resolveOpenScadDaemonMaxJobs(envWith({ AGENTSCAD_OPENSCAD_DAEMON_MAX_JOBS: bad })),
      ).toThrow(/AGENTSCAD_OPENSCAD_DAEMON_MAX_JOBS/);
    }
  });
});
