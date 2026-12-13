import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runOperation } from "@/lib/core/run-operation";
import type { CapabilitiesReport } from "@/lib/core/contracts";
import type { WatchSyncResult } from "@/lib/core/watch";
import { sha256Of } from "@/lib/core/workspace/files";
import { WatchSession } from "@/lib/core/watch/session";
import { startWatchBridge } from "@/lib/core/watch/bridge";
import type { WatchBuildRequest, WatchBuildSuccess, WatchRenderer } from "@/lib/core/watch/types";

const workspaces: string[] = [];
const sessions: WatchSession[] = [];

async function workspace(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-watch-"));
  workspaces.push(directory);
  return directory;
}

afterEach(async () => {
  for (const session of sessions.splice(0)) await session.close();
  for (const directory of workspaces.splice(0)) await fs.rm(directory, { recursive: true, force: true });
});

interface StubOptions {
  fail?: (request: WatchBuildRequest) => boolean;
  delayMs?: (request: WatchBuildRequest) => number;
}

/** Same constructor name as the renderer's compile failure, so it classifies the same way. */
class GeneratedScadCompileError extends Error {}

function stubRenderer(options: StubOptions = {}): WatchRenderer & { calls: WatchBuildRequest[] } {
  const calls: WatchBuildRequest[] = [];
  const renderer = async (request: WatchBuildRequest): Promise<WatchBuildSuccess> => {
    calls.push(request);
    const delay = options.delayMs?.(request) ?? 0;
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    if (request.signal.aborted) throw new Error("aborted");
    const stlPath = path.join(request.outputDirectory, request.basename + ".stl");
    const pngPath = path.join(request.outputDirectory, request.basename + ".png");
    if (options.fail?.(request)) {
      throw new GeneratedScadCompileError("syntax error at line 1");
    }
    await fs.writeFile(stlPath, "solid " + request.generation + " " + request.sourceSha256);
    await fs.writeFile(pngPath, "png " + request.generation);
    return {
      stlPath,
      pngPath,
      triangles: 12 + request.generation,
      warnings: [],
      diagnostics: [],
      parameters: [{ name: "width", value: 10 }],
      evidence: [],
    };
  };
  return Object.assign(renderer, { calls });
}

async function makeSession(
  root: string,
  sourceName: string,
  renderer: WatchRenderer,
  extra: Partial<ConstructorParameters<typeof WatchSession>[0]> = {},
): Promise<WatchSession> {
  const session = new WatchSession({
    workspace: root,
    realRoot: root,
    sourcePath: path.join(root, sourceName),
    outputDirectory: path.join(root, ".agentscad", "watch", "model"),
    basename: "model",
    renderer,
    ...extra,
  });
  sessions.push(session);
  return session;
}

describe("watch session", () => {
  test("publishes a build and keeps the last valid geometry after a failure", async () => {
    const root = await workspace();
    await fs.writeFile(path.join(root, "model.scad"), "width = 10; cube(width);");
    const renderer = stubRenderer({ fail: (request) => request.generation === 2 });
    const session = await makeSession(root, "model.scad", renderer);
    const events: string[] = [];
    session.on((event) => events.push(event.type));

    await session.check();
    expect(session.getState().status).toBe("ready");
    expect(session.getState().lastValid?.generation).toBe(1);
    const published = await fs.readFile(path.join(root, ".agentscad", "watch", "model", "current.stl"), "utf8");
    expect(published).toContain("solid 1");

    await fs.writeFile(path.join(root, "model.scad"), "width = ; cube(width);");
    await session.check();
    const state = session.getState();
    expect(state.status).toBe("error");
    expect(state.lastError?.code).toBe("COMPILE_FAILED");
    // The previous valid geometry is still published and readable.
    expect(state.lastValid?.generation).toBe(1);
    expect(await fs.readFile(path.join(root, ".agentscad", "watch", "model", "current.stl"), "utf8")).toContain("solid 1");
    expect(events).toContain("build-error");
  });

  test("does not rebuild when the content fingerprint is unchanged", async () => {
    const root = await workspace();
    const source = path.join(root, "model.scad");
    await fs.writeFile(source, "cube(10);");
    const renderer = stubRenderer();
    const session = await makeSession(root, "model.scad", renderer);

    await session.check();
    await session.check();
    await fs.writeFile(source, "cube(10);"); // rewritten, same content
    await session.check();

    expect(renderer.calls).toHaveLength(1);
    expect(session.getState().builds).toBe(1);
  });

  test("rebuilds when a resolved include changes", async () => {
    const root = await workspace();
    await fs.writeFile(path.join(root, "model.scad"), "include <lib.scad>\ncube(size);");
    await fs.writeFile(path.join(root, "lib.scad"), "size = 10;");
    const renderer = stubRenderer();
    const session = await makeSession(root, "model.scad", renderer);

    await session.check();
    expect(session.getState().dependencies).toEqual(["lib.scad"]);

    await fs.writeFile(path.join(root, "lib.scad"), "size = 20;");
    await session.check();
    expect(renderer.calls).toHaveLength(2);
  });

  test("discards a superseded result instead of publishing it", async () => {
    const root = await workspace();
    const source = path.join(root, "model.scad");
    await fs.writeFile(source, "cube(10);");
    const renderer = stubRenderer({ delayMs: (request) => (request.generation === 1 ? 80 : 0) });
    const session = await makeSession(root, "model.scad", renderer);

    const started = new Promise<void>((resolve) => {
      session.on((event) => {
        if (event.type === "build-start" && event.generation === 1) resolve();
      });
    });
    const first = session.check();
    await started; // the slow build is in flight before the source changes
    await fs.writeFile(source, "cube(20);");
    const second = session.check();
    await Promise.all([first, second]);

    const state = session.getState();
    expect(state.generation).toBe(2);
    expect(state.lastValid?.generation).toBe(2);
    expect(state.superseded).toBeGreaterThanOrEqual(1);
    const published = await fs.readFile(path.join(root, ".agentscad", "watch", "model", "current.stl"), "utf8");
    expect(published).toContain("solid 2");
  });

  test("detects an atomic replacement through the poll", async () => {
    const root = await workspace();
    const source = path.join(root, "model.scad");
    await fs.writeFile(source, "cube(10);");
    const renderer = stubRenderer();
    const session = await makeSession(root, "model.scad", renderer, { debounceMs: 10, pollIntervalMs: 20 });
    const built = new Promise<void>((resolve) => {
      session.on((event) => {
        if (event.type === "build-success" && event.generation === 2) resolve();
      });
    });

    const firstBuilt = new Promise<void>((resolve) => {
      session.on((event) => {
        if (event.type === "build-success" && event.generation === 1) resolve();
      });
    });
    const running = session.run();
    await firstBuilt;
    const temporary = source + ".new";
    await fs.writeFile(temporary, "cube(30);");
    await fs.rename(temporary, source); // atomic replace: new inode
    await built;
    await session.close();
    await running;

    expect(renderer.calls.length).toBeGreaterThanOrEqual(2);
    expect(session.getState().lastValid?.generation).toBe(2);
  });
});

describe("watch bridge", () => {
  test("serves state, artifacts and events and refuses writes", async () => {
    const root = await workspace();
    await fs.writeFile(path.join(root, "model.scad"), "cube(10);");
    const session = await makeSession(root, "model.scad", stubRenderer());
    await session.check();
    const bridge = await startWatchBridge({ session });

    try {
      const state = await (await fetch(bridge.url + "/state")).json();
      expect(state.status).toBe("ready");
      expect(state.lastValid.generation).toBe(1);

      const stl = await fetch(bridge.url + "/artifacts/current.stl");
      expect(stl.status).toBe(200);
      expect(await stl.text()).toContain("solid 1");

      const missing = await fetch(bridge.url + "/artifacts/../../etc/passwd");
      expect(missing.status).toBe(404);

      const write = await fetch(bridge.url + "/state", { method: "POST" });
      expect(write.status).toBe(405);

      const foreign = await fetch(bridge.url + "/state", { headers: { origin: "https://example.com" } });
      expect(foreign.headers.get("access-control-allow-origin")).toBeNull();

      const local = await fetch(bridge.url + "/state", { headers: { origin: "http://localhost:3000" } });
      expect(local.headers.get("access-control-allow-origin")).toBe("http://localhost:3000");
    } finally {
      await bridge.close();
    }
  });

  test("streams session events over SSE", async () => {
    const root = await workspace();
    await fs.writeFile(path.join(root, "model.scad"), "cube(10);");
    const session = await makeSession(root, "model.scad", stubRenderer());
    const bridge = await startWatchBridge({ session });
    try {
      const response = await fetch(bridge.url + "/events");
      const reader = response.body!.getReader();
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toContain("event: ready");
      const next = new Promise<string>((resolve) => {
        session.on((event) => {
          if (event.type === "build-success") resolve(event.type);
        });
      });
      await session.check();
      expect(await next).toBe("build-success");
      await reader.cancel();
    } finally {
      await bridge.close();
    }
  });
});

describe("watch.sync conflict handling", () => {
  test("applies an edit when the base hash still matches", async () => {
    const root = await workspace();
    const source = path.join(root, "model.scad");
    await fs.writeFile(source, "width = 10;\ncube(width);");
    const base = sha256Of(await fs.readFile(source, "utf8"));

    const response = await runOperation<WatchSyncResult>("watch.sync", {
      sourcePath: "model.scad",
      baseSha256: base,
      values: { width: 20 },
    }, { workspace: root });

    expect(response.errors).toHaveLength(0);
    expect(response.result?.applied).toBe(true);
    expect(await fs.readFile(source, "utf8")).toContain("width = 20");
  });

  test("refuses a conflicting edit, preserves both versions and never overwrites", async () => {
    const root = await workspace();
    const source = path.join(root, "model.scad");
    await fs.writeFile(source, "width = 10;\ncube(width);");
    const staleBase = sha256Of(await fs.readFile(source, "utf8"));
    await fs.writeFile(source, "width = 30;\ncube(width);"); // someone else edited
    const currentText = await fs.readFile(source, "utf8");

    const response = await runOperation("watch.sync", {
      sourcePath: "model.scad",
      baseSha256: staleBase,
      source: "width = 20;\ncube(width);",
    }, { workspace: root });

    expect(response.errors[0]?.code).toBe("CONFLICT");
    expect(response.errors[0]?.stage).toBe("watch");
    const details = response.errors[0]?.details as { preservedPath: string; currentSha256: string };
    expect(await fs.readFile(path.join(root, details.preservedPath), "utf8")).toContain("width = 20");
    expect(await fs.readFile(source, "utf8")).toBe(currentText);
  });

  test("an explicit resolution is required to replace a conflicting file", async () => {
    const root = await workspace();
    const source = path.join(root, "model.scad");
    await fs.writeFile(source, "width = 10;");
    const staleBase = sha256Of("something else");
    await fs.writeFile(source, "width = 30;");

    const kept = await runOperation<WatchSyncResult>("watch.sync", {
      sourcePath: "model.scad",
      baseSha256: staleBase,
      source: "width = 20;",
      resolve: "keep-file",
    }, { workspace: root });
    expect(kept.result?.applied).toBe(false);
    expect(await fs.readFile(source, "utf8")).toBe("width = 30;");

    const applied = await runOperation<WatchSyncResult>("watch.sync", {
      sourcePath: "model.scad",
      baseSha256: staleBase,
      source: "width = 20;",
      resolve: "apply-incoming",
    }, { workspace: root });
    expect(applied.result?.applied).toBe(true);
    expect(await fs.readFile(source, "utf8")).toBe("width = 20;");
    // The replaced version is preserved, not discarded.
    expect(applied.result?.preservedPath).toBeTruthy();
  });
});

describe("watch capability", () => {
  test("watch operations are advertised as implemented and local only", async () => {
    const root = await workspace();
    const report = await runOperation<CapabilitiesReport>("capabilities", {}, { workspace: root });
    const byName = new Map((report.result?.tools ?? []).map((tool) => [tool.name, tool]));
    expect(byName.get("watch.start")?.implemented).toBe(true);
    expect(byName.get("watch.sync")?.implemented).toBe(true);
    expect(byName.get("watch.start")?.interfaces).toEqual({ sdk: true, cli: true, mcp: false, http: false });
  });

  test("a path outside the workspace is refused", async () => {
    const root = await workspace();
    const response = await runOperation("watch.start", { sourcePath: "../outside.scad", once: true }, { workspace: root });
    expect(response.errors[0]?.code).toBe("PATH_OUTSIDE_WORKSPACE");
  });
});
