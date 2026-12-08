import { createHash } from "crypto";
import fsSync from "fs";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { spawn, type ChildProcess } from "child_process";
import openScadPolicy from "../../../config/openscad-wasm-runtime.json";
import { getOpenScadDefinitionEntries } from "@/lib/tools/scad-definitions";
import { enforceServerlessRenderCapacity } from "@/lib/tools/render-capacity";
import { csgBackendArgs, resolveCsgBackend } from "@/lib/tools/openscad-backend";
import { isEphemeralRuntime } from "@/lib/runtime-environment";

const MAX_SCAD_BYTES = 2 * 1024 * 1024;
const MAX_STL_BYTES = 6 * 1024 * 1024;
const MAX_STDERR_BYTES = 1024 * 1024;
const WASM_TIMEOUT_MS = 120_000;
const WASM_QUEUE_TIMEOUT_MS = 30_000;
const MAX_PENDING_WASM_RENDERS = 2;
const WORKER_STARTUP_TIMEOUT_MS = 15_000;
const MAX_JOBS_PER_WORKER = 64;

const NODE_BIN =
  process.env.AGENTSCAD_NODE_BIN ||
  (process.versions.bun ? process.execPath : "node");
const SANDBOX_PRELOAD_PATH = path.join(
  process.cwd(),
  "scripts",
  "openscad-wasm-sandbox.cjs"
);
const WORKER_SCRIPT_PATH = path.join(
  process.cwd(),
  "scripts",
  "openscad-wasm-worker.cjs"
);

let verifiedRuntimePath: string | null = null;
let wasmQueue: Promise<void> = Promise.resolve();
let pendingWasmRenders = 0;

function runtimePath(): string {
  return (
    process.env.AGENTSCAD_OPENSCAD_WASM_PATH ||
    path.join(
      process.cwd(),
      ".openscad-runtime",
      openScadPolicy.runtime_filename
    )
  );
}

function sha256(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

async function ensureVerifiedRuntime(): Promise<string> {
  const candidate = runtimePath();
  if (verifiedRuntimePath === candidate) return candidate;

  const runtime = process.env.AGENTSCAD_OPENSCAD_WASM_PATH
    ? await fs.readFile(
        /* turbopackIgnore: true */ process.env.AGENTSCAD_OPENSCAD_WASM_PATH
      )
    : await fs.readFile(
        path.join(process.cwd(), ".openscad-runtime", "openscad.js")
      );
  if (sha256(runtime) !== openScadPolicy.runtime_sha256) {
    throw new Error(
      "Bundled OpenSCAD WASM failed its integrity check; refusing to execute it"
    );
  }
  verifiedRuntimePath = candidate;
  return candidate;
}

function definitionArgs(definitions?: Record<string, unknown>): string[] {
  return getOpenScadDefinitionEntries(definitions).flatMap(([key, value]) => [
    "-D",
    `${key}=${value}`,
  ]);
}

function resolveMaxJobsPerWorker(
  env: NodeJS.ProcessEnv = process.env
): number {
  const raw = env.AGENTSCAD_WASM_MAX_JOBS_PER_WORKER?.trim();
  if (!raw) return MAX_JOBS_PER_WORKER;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 1000) {
    throw new Error(
      "AGENTSCAD_WASM_MAX_JOBS_PER_WORKER must be an integer between 1 and 1000"
    );
  }
  return parsed;
}

export function resolveWasmConcurrency(
  env: NodeJS.ProcessEnv = process.env
): number {
  const raw = env.AGENTSCAD_WASM_CONCURRENCY?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 8) {
      throw new Error(
        "AGENTSCAD_WASM_CONCURRENCY must be an integer between 1 and 8"
      );
    }
    return parsed;
  }
  if (isEphemeralRuntime(env) || !shouldUseWasmWorkerPool(env)) return 1;
  return Math.min(4, Math.max(1, Math.floor(os.availableParallelism() / 2)));
}

export function shouldUseWasmWorkerPool(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (env.AGENTSCAD_WASM_WORKER_POOL === "0") return false;
  if (env.AGENTSCAD_WASM_WORKER_POOL === "1") return true;
  return !isEphemeralRuntime(env);
}

export function buildOpenScadWasmEnv(
  sandboxRoot = os.tmpdir()
): NodeJS.ProcessEnv {
  return {
    HOME: sandboxRoot,
    LANG: "C.UTF-8",
    NODE_ENV: "production",
    PATH: process.env.PATH,
    TMPDIR: sandboxRoot,
    TZ: "UTC",
    OPENSCADPATH: "",
  };
}

function maskScadCommentsAndStrings(source: string): string {
  let result = "";
  let index = 0;
  let state: "code" | "line-comment" | "block-comment" | "string" = "code";

  while (index < source.length) {
    const current = source[index];
    const next = source[index + 1];

    if (state === "code" && current === "/" && next === "/") {
      result += "  ";
      index += 2;
      state = "line-comment";
      continue;
    }
    if (state === "code" && current === "/" && next === "*") {
      result += "  ";
      index += 2;
      state = "block-comment";
      continue;
    }
    if (state === "code" && current === '"') {
      result += " ";
      index += 1;
      state = "string";
      continue;
    }
    if (state === "line-comment") {
      result += current === "\n" ? "\n" : " ";
      index += 1;
      if (current === "\n") state = "code";
      continue;
    }
    if (state === "block-comment") {
      if (current === "*" && next === "/") {
        result += "  ";
        index += 2;
        state = "code";
      } else {
        result += current === "\n" ? "\n" : " ";
        index += 1;
      }
      continue;
    }
    if (state === "string") {
      if (current === "\\") {
        result += next === "\n" ? " \n" : "  ";
        index += Math.min(2, source.length - index);
      } else {
        result += current === "\n" ? "\n" : " ";
        index += 1;
        if (current === '"') state = "code";
      }
      continue;
    }

    result += current;
    index += 1;
  }

  return result;
}

export async function prepareScadForWasm(scadSource: string): Promise<string> {
  if (Buffer.byteLength(scadSource, "utf8") > MAX_SCAD_BYTES) {
    throw new Error("SCAD source exceeds the 2 MB serverless render limit");
  }

  const maskedSource = maskScadCommentsAndStrings(scadSource);
  const directives = Array.from(
    maskedSource.matchAll(/\b(?:include|use)\s*<([^>\r\n]+)>\s*;?/gi)
  );
  const unresolvedIncludes = directives
    .map((match) => match[1].trim())
    .filter((library) => library !== "agentscad_std.scad");
  if (unresolvedIncludes.length > 0) {
    throw new Error(
      `OpenSCAD WASM cannot resolve external libraries: ${unresolvedIncludes.join(", ")}`
    );
  }

  const standardDirectives = directives.filter(
    (match) => match[1].trim() === "agentscad_std.scad"
  );
  const usesStandardLibrary = standardDirectives.length > 0;
  let prepared = scadSource;
  for (const directive of standardDirectives.reverse()) {
    const start = directive.index ?? 0;
    prepared =
      prepared.slice(0, start) +
      " ".repeat(directive[0].length) +
      prepared.slice(start + directive[0].length);
  }
  if (usesStandardLibrary) {
    const standardLibrary = await fs.readFile(
      path.join(process.cwd(), "openscad_lib", "agentscad_std.scad"),
      "utf8"
    );
    prepared = `${standardLibrary}\n\n${prepared}`;
  }

  const executableSource = maskScadCommentsAndStrings(prepared);
  const unsupportedPrimitives = Array.from(
    executableSource.matchAll(/\b(import|surface|text)\s*\(/g),
    (match) => match[1]
  );
  if (unsupportedPrimitives.length > 0) {
    throw new Error(
      `OpenSCAD WASM does not support external files or fonts: ${Array.from(
        new Set(unsupportedPrimitives)
      ).join(", ")}`
    );
  }

  return prepared;
}

// ---------- Warm sandboxed WASM worker pool ----------

interface WorkerJobReply {
  type?: string;
  id?: number | null;
  code?: number;
  stderr?: string;
}

interface ActiveWorkerJob {
  id: number;
  resolve: (reply: { code: number; stderr: string }) => void;
  reject: (err: Error) => void;
}

interface WarmWorker {
  child: ChildProcess;
  root: string;
  runtimePath: string;
  jobsCompleted: number;
  inFlightFsOps: number;
  rootRemoved: boolean;
  destroyed: boolean;
  stdoutBuffer: string;
  stderrTail: string;
  activeJob: ActiveWorkerJob | null;
  onExitListeners: Array<(err: Error) => void>;
}

interface PoolWaiter {
  runtimePath: string;
  signal?: AbortSignal;
  resolve: (worker: WarmWorker) => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}

const allWorkers = new Set<WarmWorker>();
const idleWorkers: WarmWorker[] = [];
const poolWaiters: PoolWaiter[] = [];
let spawningCount = 0;
let nextJobSeq = 1;
let exitHookRegistered = false;

function registerExitCleanup(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once("exit", () => {
    for (const worker of [...allWorkers]) {
      try {
        worker.child.kill("SIGKILL");
      } catch {}
      try {
        fsSync.rmSync(worker.root, { recursive: true, force: true });
      } catch {}
    }
    allWorkers.clear();
  });
}

function setWorkerIdleHandles(worker: WarmWorker, idle: boolean): void {
  const fn = idle ? "unref" : "ref";
  try {
    (worker.child as unknown as Record<string, (() => void) | undefined>)[fn]?.();
    (worker.child.stdin as unknown as Record<string, (() => void) | undefined> | null)?.[fn]?.();
    (worker.child.stdout as unknown as Record<string, (() => void) | undefined> | null)?.[fn]?.();
    (worker.child.stderr as unknown as Record<string, (() => void) | undefined> | null)?.[fn]?.();
  } catch {}
}

function cleanupWorkerRootIfDone(worker: WarmWorker): void {
  if (!worker.destroyed || worker.inFlightFsOps > 0 || worker.rootRemoved) {
    return;
  }
  worker.rootRemoved = true;
  void fs.rm(worker.root, { recursive: true, force: true }).catch(() => {});
}

function destroyWorker(worker: WarmWorker, reason = "OpenSCAD WASM worker terminated"): void {
  if (worker.destroyed) return;
  worker.destroyed = true;
  allWorkers.delete(worker);
  const idleIdx = idleWorkers.indexOf(worker);
  if (idleIdx !== -1) idleWorkers.splice(idleIdx, 1);

  if (worker.activeJob) {
    const job = worker.activeJob;
    worker.activeJob = null;
    job.reject(new Error(reason));
  }
  while (worker.onExitListeners.length > 0) {
    const listener = worker.onExitListeners.shift()!;
    listener(new Error(reason));
  }
  try {
    worker.child.kill("SIGKILL");
  } catch {}
  cleanupWorkerRootIfDone(worker);
  pumpPoolWaiters();
}

function pumpPoolWaiters(): void {
  while (poolWaiters.length > 0 && idleWorkers.length > 0) {
    const waiter = poolWaiters.shift()!;
    waiter.cleanup();
    let worker = idleWorkers.pop()!;
    while (worker && (worker.destroyed || worker.runtimePath !== waiter.runtimePath)) {
      destroyWorker(worker);
      worker = idleWorkers.pop()!;
    }
    if (worker) {
      setWorkerIdleHandles(worker, false);
      waiter.resolve(worker);
    } else {
      poolWaiters.unshift(waiter);
      break;
    }
  }

  const concurrency = resolveWasmConcurrency();
  while (poolWaiters.length > 0 && allWorkers.size + spawningCount < concurrency) {
    const waiter = poolWaiters.shift()!;
    waiter.cleanup();
    if (waiter.signal?.aborted) {
      waiter.reject((waiter.signal.reason as Error) ?? new Error("Render cancelled"));
      continue;
    }
    spawningCount += 1;
    void spawnWarmWorker(waiter.runtimePath).then(
      (worker) => {
        spawningCount -= 1;
        if (waiter.signal?.aborted) {
          releaseWorker(worker);
          waiter.reject((waiter.signal.reason as Error) ?? new Error("Render cancelled"));
        } else {
          waiter.resolve(worker);
        }
        pumpPoolWaiters();
      },
      (err) => {
        spawningCount -= 1;
        waiter.reject(err instanceof Error ? err : new Error(String(err)));
        pumpPoolWaiters();
      }
    );
  }
}

async function spawnWarmWorker(executablePath: string): Promise<WarmWorker> {
  registerExitCleanup();
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "agentscad-openscad-worker-")
  );
  const env: NodeJS.ProcessEnv = {
    ...buildOpenScadWasmEnv(root),
    AGENTSCAD_WASM_WORKER_ROOT: root,
    AGENTSCAD_WASM_RUNTIME_PATH: executablePath,
    AGENTSCAD_WASM_MAX_JOBS_PER_WORKER: String(resolveMaxJobsPerWorker()),
  };
  const child = spawn(
    NODE_BIN,
    [
      "--max-old-space-size=384",
      "--wasm-max-mem-pages=4096",
      "--wasm-max-committed-code-mb=128",
      "--require",
      SANDBOX_PRELOAD_PATH,
      WORKER_SCRIPT_PATH,
    ],
    {
      cwd: root,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    }
  );

  const worker: WarmWorker = {
    child,
    root,
    runtimePath: executablePath,
    jobsCompleted: 0,
    inFlightFsOps: 0,
    rootRemoved: false,
    destroyed: false,
    stdoutBuffer: "",
    stderrTail: "",
    activeJob: null,
    onExitListeners: [],
  };
  allWorkers.add(worker);

  return await new Promise<WarmWorker>((resolve, reject) => {
    let settled = false;
    const startupTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      destroyWorker(worker, "OpenSCAD WASM worker startup timed out");
      reject(new Error("OpenSCAD WASM worker startup timed out"));
    }, WORKER_STARTUP_TIMEOUT_MS);

    const failStartup = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(startupTimer);
      destroyWorker(worker, err.message);
      reject(err);
    };

    child.stderr?.on("data", (chunk: Buffer) => {
      worker.stderrTail = (worker.stderrTail + chunk.toString("utf8")).slice(-4000);
    });

    child.on("error", (err) => {
      if (!settled) {
        failStartup(err);
      } else {
        destroyWorker(worker, `OpenSCAD WASM worker error: ${err.message}`);
      }
    });

    child.on("close", (code, sig) => {
      const detail = worker.stderrTail.trim();
      const msg = `OpenSCAD WASM failed (${sig ?? `exit ${code}`}): ${detail || "worker exited unexpectedly"}`;
      if (!settled) {
        failStartup(new Error(msg));
      } else {
        destroyWorker(worker, msg);
      }
    });

    child.stdout?.on("data", (chunk: Buffer) => {
      worker.stdoutBuffer += chunk.toString("utf8");
      let idx: number;
      while ((idx = worker.stdoutBuffer.indexOf("\n")) !== -1) {
        const line = worker.stdoutBuffer.slice(0, idx).trim();
        worker.stdoutBuffer = worker.stdoutBuffer.slice(idx + 1);
        if (!line) continue;
        let msg: WorkerJobReply;
        try {
          msg = JSON.parse(line) as WorkerJobReply;
        } catch (err) {
          if (!settled) {
            failStartup(new Error(`Invalid worker handshake: ${String(err)}`));
          } else {
            destroyWorker(worker, `Corrupt worker output: ${String(err)}`);
          }
          return;
        }
        if (msg.type === "ready" && !settled) {
          settled = true;
          clearTimeout(startupTimer);
          resolve(worker);
          continue;
        }
        if (msg.type === "result" && worker.activeJob && msg.id === worker.activeJob.id) {
          const job = worker.activeJob;
          worker.activeJob = null;
          job.resolve({
            code: typeof msg.code === "number" ? msg.code : 1,
            stderr: typeof msg.stderr === "string" ? msg.stderr : "",
          });
        }
      }
    });
  });
}

async function acquireWorker(
  executablePath: string,
  signal?: AbortSignal
): Promise<WarmWorker> {
  signal?.throwIfAborted();

  while (idleWorkers.length > 0) {
    const candidate = idleWorkers.pop()!;
    if (candidate.destroyed || candidate.runtimePath !== executablePath) {
      destroyWorker(candidate);
      continue;
    }
    setWorkerIdleHandles(candidate, false);
    return candidate;
  }

  const concurrency = resolveWasmConcurrency();
  const maxPending = Math.max(4, concurrency * 4);

  if (allWorkers.size + spawningCount < concurrency) {
    spawningCount += 1;
    try {
      const worker = await spawnWarmWorker(executablePath);
      if (signal?.aborted) {
        releaseWorker(worker);
        signal.throwIfAborted();
      }
      return worker;
    } finally {
      spawningCount -= 1;
      pumpPoolWaiters();
    }
  }

  if (poolWaiters.length >= maxPending) {
    throw new Error("OpenSCAD WASM renderer is busy; retry this render shortly");
  }

  return await new Promise<WarmWorker>((resolve, reject) => {
    let queueTimer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const cleanup = () => {
      if (queueTimer) clearTimeout(queueTimer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    };
    const waiter: PoolWaiter = {
      runtimePath: executablePath,
      signal,
      resolve,
      reject,
      cleanup,
    };
    onAbort = () => {
      const idx = poolWaiters.indexOf(waiter);
      if (idx !== -1) poolWaiters.splice(idx, 1);
      cleanup();
      reject((signal?.reason as Error) ?? new Error("Render cancelled"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    queueTimer = setTimeout(() => {
      const idx = poolWaiters.indexOf(waiter);
      if (idx !== -1) poolWaiters.splice(idx, 1);
      cleanup();
      reject(new Error("OpenSCAD WASM renderer queue wait exceeded 30 seconds"));
    }, WASM_QUEUE_TIMEOUT_MS);
    poolWaiters.push(waiter);
  });
}

function releaseWorker(worker: WarmWorker): void {
  if (worker.destroyed) {
    cleanupWorkerRootIfDone(worker);
    return;
  }
  if (worker.jobsCompleted >= resolveMaxJobsPerWorker()) {
    destroyWorker(worker);
    return;
  }
  const idx = poolWaiters.findIndex((w) => w.runtimePath === worker.runtimePath);
  if (idx !== -1) {
    const [waiter] = poolWaiters.splice(idx, 1);
    waiter.cleanup();
    waiter.resolve(worker);
    return;
  }
  setWorkerIdleHandles(worker, true);
  idleWorkers.push(worker);
}

async function executeWasmWithPool(
  scadSource: string,
  definitions?: Record<string, unknown>,
  signal?: AbortSignal
): Promise<Buffer> {
  signal?.throwIfAborted();
  const executable = await ensureVerifiedRuntime();
  const prepared = await prepareScadForWasm(scadSource);
  await enforceServerlessRenderCapacity();

  const worker = await acquireWorker(executable, signal);
  worker.inFlightFsOps += 1;
  const jobId = nextJobSeq++;
  let jobDir: string | null = null;
  let workerPoisoned = false;

  try {
    jobDir = await fs.mkdtemp(path.join(worker.root, "job-"));
    const inFile = path.join(jobDir, "in.scad");
    const outFile = path.join(jobDir, "out.stl");
    await fs.writeFile(inFile, prepared, "utf8");
    const args = [
      ...definitionArgs(definitions),
      ...csgBackendArgs(resolveCsgBackend()),
    ];

    const reply = await new Promise<{ code: number; stderr: string }>(
      (resolve, reject) => {
        let settled = false;
        const cleanup = () => {
          clearTimeout(timer);
          if (onAbort) signal?.removeEventListener("abort", onAbort);
        };
        const finishErr = (err: Error) => {
          if (settled) return;
          settled = true;
          workerPoisoned = true;
          cleanup();
          reject(err);
        };
        const onAbort = () => {
          finishErr((signal?.reason as Error) ?? new Error("Render cancelled"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) {
          onAbort();
          return;
        }
        const timer = setTimeout(() => {
          finishErr(new Error("OpenSCAD WASM render timed out after 120 seconds"));
        }, WASM_TIMEOUT_MS);

        worker.activeJob = {
          id: jobId,
          resolve: (res) => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(res);
          },
          reject: finishErr,
        };

        if (!worker.child.stdin || worker.child.stdin.destroyed) {
          finishErr(new Error("OpenSCAD WASM worker stdin closed"));
          return;
        }
        worker.child.stdin.write(
          `${JSON.stringify({ id: jobId, args, inFile, outFile })}\n`,
          (err) => {
            if (err) finishErr(err);
          }
        );
      }
    );

    worker.jobsCompleted += 1;

    if (reply.code !== 0) {
      throw new Error(
        `OpenSCAD WASM failed (exit ${reply.code}): ${
          reply.stderr || "no diagnostic output"
        }`
      );
    }

    let stat: fsSync.Stats;
    try {
      stat = await fs.stat(outFile);
    } catch {
      throw new Error("OpenSCAD WASM produced an empty STL");
    }
    if (stat.size > MAX_STL_BYTES) {
      throw new Error("OpenSCAD WASM output exceeded the 6 MB limit");
    }
    const output = await fs.readFile(outFile);
    if (output.length < 84) {
      throw new Error("OpenSCAD WASM produced an empty STL");
    }
    return output;
  } finally {
    if (jobDir) {
      await fs.rm(jobDir, { recursive: true, force: true }).catch(() => {});
    }
    worker.inFlightFsOps -= 1;
    if (workerPoisoned || worker.destroyed) {
      destroyWorker(worker);
      cleanupWorkerRootIfDone(worker);
    } else {
      releaseWorker(worker);
    }
  }
}

// ---------- Legacy one-shot CLI WASM path (used when AGENTSCAD_WASM_WORKER_POOL=0) ----------

async function withWasmSlot<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  if (pendingWasmRenders >= MAX_PENDING_WASM_RENDERS) {
    throw new Error("OpenSCAD WASM renderer is busy; retry this render shortly");
  }
  pendingWasmRenders += 1;
  const previous = wasmQueue;
  let release = () => {};
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  wasmQueue = previous.then(() => current);
  try {
    let queueTimer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    await Promise.race([
      previous,
      new Promise<never>((_, reject) => {
        onAbort = () => reject(signal?.reason ?? new Error("Render cancelled"));
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) onAbort();
      }),
      new Promise<never>((_, reject) => {
        queueTimer = setTimeout(
          () =>
            reject(
              new Error(
                "OpenSCAD WASM renderer queue wait exceeded 30 seconds"
              )
            ),
          WASM_QUEUE_TIMEOUT_MS
        );
      }),
    ]).finally(() => {
      if (queueTimer) clearTimeout(queueTimer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    });
    signal?.throwIfAborted();
    return await operation();
  } finally {
    release();
    pendingWasmRenders -= 1;
  }
}

async function executeWasmOneShot(
  scadSource: string,
  definitions?: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Buffer> {
  signal?.throwIfAborted();
  const executable = await ensureVerifiedRuntime();
  const prepared = await prepareScadForWasm(scadSource);

  return withWasmSlot(async () => {
    signal?.throwIfAborted();
    await enforceServerlessRenderCapacity();
    const sandboxRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), "agentscad-openscad-sandbox-")
    );
    try {
      return await new Promise<Buffer>((resolve, reject) => {
        const child = spawn(
          NODE_BIN,
          [
            "--max-old-space-size=384",
            "--wasm-max-mem-pages=4096",
            "--wasm-max-committed-code-mb=128",
            "--require",
            SANDBOX_PRELOAD_PATH,
            executable,
            ...definitionArgs(definitions),
            ...csgBackendArgs(resolveCsgBackend()),
            "--export-format",
            "binstl",
            "-o",
            "-",
            "-",
          ],
          {
            cwd: sandboxRoot,
            env: buildOpenScadWasmEnv(sandboxRoot),
            stdio: ["pipe", "pipe", "pipe"],
            signal,
          }
        );
        const stdout: Buffer[] = [];
        const stderr: Buffer[] = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let settled = false;

        const finish = (error?: Error, output?: Buffer) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (error) reject(error);
          else resolve(output ?? Buffer.alloc(0));
        };

        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          finish(new Error("OpenSCAD WASM render timed out after 120 seconds"));
        }, WASM_TIMEOUT_MS);

        child.stdout.on("data", (chunk: Buffer) => {
          stdoutBytes += chunk.length;
          if (stdoutBytes > MAX_STL_BYTES) {
            child.kill("SIGKILL");
            finish(new Error("OpenSCAD WASM output exceeded the 6 MB limit"));
            return;
          }
          stdout.push(chunk);
        });
        child.stderr.on("data", (chunk: Buffer) => {
          if (stderrBytes >= MAX_STDERR_BYTES) return;
          const remaining = MAX_STDERR_BYTES - stderrBytes;
          const retained = chunk.subarray(0, remaining);
          stderr.push(retained);
          stderrBytes += retained.length;
        });
        child.on("error", (error) => finish(error));
        child.on("close", (code, signal) => {
          if (settled) return;
          if (code !== 0) {
            const detail = Buffer.concat(stderr)
              .toString("utf8")
              .trim()
              .slice(-4000);
            finish(
              new Error(
                `OpenSCAD WASM failed (${signal ?? `exit ${code}`}): ${
                  detail || "no diagnostic output"
                }`
              )
            );
            return;
          }
          const output = Buffer.concat(stdout);
          if (output.length < 84) {
            finish(new Error("OpenSCAD WASM produced an empty STL"));
            return;
          }
          finish(undefined, output);
        });

        child.stdin.on("error", (error) => finish(error));
        child.stdin.end(prepared, "utf8");
      });
    } finally {
      await fs.rm(sandboxRoot, { recursive: true, force: true });
    }
  }, signal);
}

export async function renderScadToStlWasm(
  scadSource: string,
  definitions?: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Buffer> {
  signal?.throwIfAborted();
  if (!shouldUseWasmWorkerPool()) {
    return executeWasmOneShot(scadSource, definitions, signal);
  }
  return executeWasmWithPool(scadSource, definitions, signal);
}

export function resetOpenScadWasmRuntimeForTests(): void {
  verifiedRuntimePath = null;
  wasmQueue = Promise.resolve();
  pendingWasmRenders = 0;
  while (poolWaiters.length > 0) {
    const waiter = poolWaiters.shift()!;
    waiter.cleanup();
    waiter.reject(new Error("OpenSCAD WASM runtime reset"));
  }
  for (const worker of [...allWorkers]) {
    destroyWorker(worker, "OpenSCAD WASM runtime reset");
  }
}
