import type { ChildProcess } from "child_process";
import { spawn } from "child_process";
import fsSync from "fs";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { isEphemeralRuntime } from "@/lib/runtime-environment";
import { getOpenScadDefinitionEntries } from "@/lib/tools/scad-definitions";
import { buildOpenScadExecEnv } from "@/lib/tools/scad-library-resolver";
import { OpenScadTimeoutError, type OpenScadTimeoutStage } from "@/lib/tools/scad-timeout";

const DEFAULT_DAEMON_MAX_JOBS = 256;
const DAEMON_STARTUP_TIMEOUT_MS = 15_000;
const DAEMON_QUEUE_TIMEOUT_MS = 60_000;

export function resolveOpenScadDaemonPath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return (
    env.AGENTSCAD_OPENSCAD_DAEMON_BIN?.trim() ||
    path.join(process.cwd(), ".openscad-runtime", "openscad-daemon")
  );
}

export function shouldUseOpenScadDaemon(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const backend = env.AGENTSCAD_OPENSCAD_BACKEND?.trim();
  const ephemeral = isEphemeralRuntime(env);
  if (ephemeral) return false;
  if (backend !== "native" && backend === "wasm") return false;
  if (env.OPENSCAD_BIN?.trim()) return false;
  if (env.AGENTSCAD_OPENSCAD_DAEMON === "0") return false;

  const daemonBin = resolveOpenScadDaemonPath(env);
  try {
    fsSync.accessSync(daemonBin, fsSync.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveOpenScadDaemonConcurrency(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw =
    env.AGENTSCAD_OPENSCAD_DAEMON_CONCURRENCY?.trim() ||
    env.AGENTSCAD_RENDER_CONCURRENCY?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 16) {
      throw new Error(
        "AGENTSCAD_OPENSCAD_DAEMON_CONCURRENCY must be an integer between 1 and 16",
      );
    }
    return parsed;
  }
  return Math.min(8, Math.max(2, os.availableParallelism()));
}

export function resolveOpenScadDaemonMaxJobs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env.AGENTSCAD_OPENSCAD_DAEMON_MAX_JOBS?.trim();
  if (!raw) return DEFAULT_DAEMON_MAX_JOBS;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 5000) {
    throw new Error(
      "AGENTSCAD_OPENSCAD_DAEMON_MAX_JOBS must be an integer between 1 and 5000",
    );
  }
  return parsed;
}

interface DaemonJobReply {
  type?: string;
  id?: number;
  code?: number;
  stderr?: string;
}

interface ActiveDaemonJob {
  id: number;
  resolve: (result: { code: number; stderr: string }) => void;
  reject: (error: Error) => void;
}

interface WarmDaemonWorker {
  child: ChildProcess;
  workerKey: string;
  binPath: string;
  jobsCompleted: number;
  destroyed: boolean;
  stdoutBuffer: string;
  stderrTail: string;
  activeJob: ActiveDaemonJob | null;
}

interface DaemonPoolWaiter {
  workerKey: string;
  binPath: string;
  execEnv: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  resolve: (worker: WarmDaemonWorker) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}

const allWorkers = new Set<WarmDaemonWorker>();
const idleWorkers: WarmDaemonWorker[] = [];
const poolWaiters: DaemonPoolWaiter[] = [];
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
    }
    allWorkers.clear();
  });
}

function setWorkerIdleHandles(worker: WarmDaemonWorker, idle: boolean): void {
  const fn = idle ? "unref" : "ref";
  try {
    (worker.child as unknown as Record<string, (() => void) | undefined>)[fn]?.();
    (worker.child.stdin as unknown as Record<string, (() => void) | undefined> | null)?.[fn]?.();
    (worker.child.stdout as unknown as Record<string, (() => void) | undefined> | null)?.[fn]?.();
    (worker.child.stderr as unknown as Record<string, (() => void) | undefined> | null)?.[fn]?.();
  } catch {}
}

function destroyWorker(
  worker: WarmDaemonWorker,
  reason = "OpenSCAD daemon worker terminated",
): void {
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
  try {
    worker.child.kill("SIGKILL");
  } catch {}
  pumpPoolWaiters();
}

function pumpPoolWaiters(): void {
  while (poolWaiters.length > 0 && idleWorkers.length > 0) {
    const waiter = poolWaiters.shift()!;
    waiter.cleanup();
    let worker = idleWorkers.pop()!;
    while (worker && (worker.destroyed || worker.workerKey !== waiter.workerKey)) {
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

  const concurrency = resolveOpenScadDaemonConcurrency();
  while (poolWaiters.length > 0 && allWorkers.size + spawningCount < concurrency) {
    const waiter = poolWaiters.shift()!;
    waiter.cleanup();
    if (waiter.signal?.aborted) {
      waiter.reject((waiter.signal.reason as Error) ?? new Error("OpenSCAD render cancelled"));
      continue;
    }
    spawningCount += 1;
    void spawnDaemonWorker(waiter.binPath, waiter.workerKey, waiter.execEnv).then(
      (worker) => {
        spawningCount -= 1;
        if (waiter.signal?.aborted) {
          releaseWorker(worker);
          waiter.reject((waiter.signal.reason as Error) ?? new Error("OpenSCAD render cancelled"));
        } else {
          waiter.resolve(worker);
        }
        pumpPoolWaiters();
      },
      (err) => {
        spawningCount -= 1;
        waiter.reject(err instanceof Error ? err : new Error(String(err)));
        pumpPoolWaiters();
      },
    );
  }
}

async function spawnDaemonWorker(
  binPath: string,
  workerKey: string,
  execEnv: NodeJS.ProcessEnv,
): Promise<WarmDaemonWorker> {
  registerExitCleanup();
  const child = spawn(binPath, ["--daemon"], {
    env: execEnv,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const worker: WarmDaemonWorker = {
    child,
    workerKey,
    binPath,
    jobsCompleted: 0,
    destroyed: false,
    stdoutBuffer: "",
    stderrTail: "",
    activeJob: null,
  };
  allWorkers.add(worker);

  return await new Promise<WarmDaemonWorker>((resolve, reject) => {
    let settled = false;
    const startupTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      destroyWorker(worker, "OpenSCAD daemon startup timed out");
      reject(new Error("OpenSCAD daemon startup timed out"));
    }, DAEMON_STARTUP_TIMEOUT_MS);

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
        destroyWorker(worker, `OpenSCAD daemon worker error: ${err.message}`);
      }
    });

    child.on("close", (code, sig) => {
      const detail = worker.stderrTail.trim();
      const msg = `OpenSCAD daemon failed (${sig ?? `exit ${code}`}): ${
        detail || "worker exited unexpectedly"
      }`;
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
        let msg: DaemonJobReply;
        try {
          msg = JSON.parse(line) as DaemonJobReply;
        } catch (err) {
          if (!settled) {
            failStartup(new Error(`Invalid daemon handshake: ${String(err)}`));
          } else {
            destroyWorker(worker, `Corrupt daemon output: ${String(err)}`);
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
  binPath: string,
  workerKey: string,
  execEnv: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<WarmDaemonWorker> {
  signal?.throwIfAborted();

  while (idleWorkers.length > 0) {
    const candidate = idleWorkers.pop()!;
    if (candidate.destroyed || candidate.workerKey !== workerKey) {
      destroyWorker(candidate);
      continue;
    }
    setWorkerIdleHandles(candidate, false);
    return candidate;
  }

  const concurrency = resolveOpenScadDaemonConcurrency();
  const maxPending = Math.max(8, concurrency * 8);

  if (allWorkers.size + spawningCount < concurrency) {
    spawningCount += 1;
    try {
      const worker = await spawnDaemonWorker(binPath, workerKey, execEnv);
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
    throw new Error("OpenSCAD daemon queue is busy; retry this render shortly");
  }

  return await new Promise<WarmDaemonWorker>((resolve, reject) => {
    let queueTimer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const cleanup = () => {
      if (queueTimer) clearTimeout(queueTimer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    };
    const waiter: DaemonPoolWaiter = {
      workerKey,
      binPath,
      execEnv,
      signal,
      resolve,
      reject,
      cleanup,
    };
    onAbort = () => {
      const idx = poolWaiters.indexOf(waiter);
      if (idx !== -1) poolWaiters.splice(idx, 1);
      cleanup();
      reject((signal?.reason as Error) ?? new Error("OpenSCAD render cancelled"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    queueTimer = setTimeout(() => {
      const idx = poolWaiters.indexOf(waiter);
      if (idx !== -1) poolWaiters.splice(idx, 1);
      cleanup();
      reject(new Error("OpenSCAD daemon queue wait exceeded 60 seconds"));
    }, DAEMON_QUEUE_TIMEOUT_MS);
    poolWaiters.push(waiter);
  });
}

function releaseWorker(worker: WarmDaemonWorker): void {
  if (worker.destroyed) return;
  if (worker.jobsCompleted >= resolveOpenScadDaemonMaxJobs()) {
    destroyWorker(worker);
    return;
  }
  const idx = poolWaiters.findIndex((w) => w.workerKey === worker.workerKey);
  if (idx !== -1) {
    const [waiter] = poolWaiters.splice(idx, 1);
    waiter.cleanup();
    waiter.resolve(worker);
    return;
  }
  setWorkerIdleHandles(worker, true);
  idleWorkers.push(worker);
}

export async function renderScadStlWithDaemon(input: {
  scadFilePath?: string;
  scadSource?: string;
  outFilePath: string;
  definitions?: Record<string, unknown>;
  backend: "Manifold" | "CGAL";
  stage: OpenScadTimeoutStage;
  failurePrefix: string;
  timeoutMs: number;
  signal?: AbortSignal;
  onDiagnostic?: (message: string) => void;
}): Promise<string> {
  input.signal?.throwIfAborted();
  const binPath = resolveOpenScadDaemonPath();
  const execEnv = await buildOpenScadExecEnv();
  const workerKey = `${binPath}\0${execEnv.OPENSCADPATH ?? ""}`;
  const defines = getOpenScadDefinitionEntries(input.definitions).map(
    ([key, value]) => `${key}=${value}`,
  );

  const worker = await acquireWorker(binPath, workerKey, execEnv, input.signal);
  const jobId = nextJobSeq++;
  const startedAt = Date.now();
  let workerPoisoned = false;

  try {
    const reply = await new Promise<{ code: number; stderr: string }>(
      (resolve, reject) => {
        let settled = false;
        const cleanup = () => {
          clearTimeout(timer);
          if (onAbort) input.signal?.removeEventListener("abort", onAbort);
        };
        const finishErr = (err: Error) => {
          if (settled) return;
          settled = true;
          workerPoisoned = true;
          cleanup();
          reject(err);
        };
        const onAbort = () => {
          finishErr(
            (input.signal?.reason as Error) ?? new Error("OpenSCAD render cancelled"),
          );
        };
        input.signal?.addEventListener("abort", onAbort, { once: true });
        if (input.signal?.aborted) {
          onAbort();
          return;
        }
        const timer = setTimeout(() => {
          finishErr(
            new OpenScadTimeoutError({
              stage: input.stage,
              timeoutMs: input.timeoutMs,
              elapsedMs: Date.now() - startedAt,
              backend: "native",
              diagnostics: worker.stderrTail.trim().slice(-1000) || undefined,
            }),
          );
        }, input.timeoutMs);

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
          finishErr(new Error("OpenSCAD daemon stdin closed"));
          return;
        }
        const payload = JSON.stringify({
          id: jobId,
          ...(input.scadFilePath ? { inFile: input.scadFilePath } : {}),
          ...(input.scadSource !== undefined ? { source: input.scadSource } : {}),
          outFile: input.outFilePath,
          defines,
          backend: input.backend,
          exportFormat: "binstl",
        });
        worker.child.stdin.write(`${payload}\n`, (err) => {
          if (err) finishErr(err);
        });
      },
    );

    worker.jobsCompleted += 1;
    const diagnosticOutput = reply.stderr.trim();
    if (diagnosticOutput) {
      input.onDiagnostic?.(diagnosticOutput.slice(-1000));
    }
    if (reply.code !== 0) {
      const detail = diagnosticOutput.slice(-4000);
      throw new Error(
        detail ? `${input.failurePrefix}\n${detail}` : input.failurePrefix,
      );
    }

    await fs.access(input.outFilePath);
    return reply.stderr;
  } finally {
    if (workerPoisoned || worker.destroyed) {
      destroyWorker(worker);
    } else {
      releaseWorker(worker);
    }
  }
}

export function resetOpenScadDaemonRuntimeForTests(): void {
  while (poolWaiters.length > 0) {
    const waiter = poolWaiters.shift()!;
    waiter.cleanup();
    waiter.reject(new Error("OpenSCAD daemon runtime reset"));
  }
  for (const worker of [...allWorkers]) {
    destroyWorker(worker, "OpenSCAD daemon runtime reset");
  }
}
