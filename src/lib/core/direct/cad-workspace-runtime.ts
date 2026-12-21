import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

const execute = promisify(execFile);
const STARTUP_MS = 45_000;
const REQUEST_MS = 650_000;
const IDLE_MS = 60_000;
// Match Python coordinator's bound; retire before that worker can exit during reuse.
const MAX_JOBS = 32;

interface RuntimeRequest {
  python: string;
  project: string;
  workerDirectory: string;
  root: string;
  callLog: string;
  signal?: AbortSignal;
  offlineStep: boolean;
  isolationKey?: string;
}

interface Reply {
  id?: number;
  ready?: boolean;
  version?: number;
  ok?: boolean;
  error?: string;
}
interface Worker {
  key: string;
  child: ChildProcessWithoutNullStreams;
  busy: boolean;
  dead: boolean;
  count: number;
  idle?: ReturnType<typeof setTimeout>;
  wait?: { resolve: (value: Reply) => void; reject: (error: Error) => void };
  close: Promise<void>;
}
let active: Worker | undefined;
let nextId = 1;
let exitRegistered = false;

function handles(worker: Worker, idle: boolean) {
  const name = idle ? "unref" : "ref";
  for (const handle of [worker.child, worker.child.stdin, worker.child.stdout, worker.child.stderr]) {
    (handle as unknown as Record<string, (() => void) | undefined>)[name]?.();
  }
}

function destroy(worker: Worker, reason: string) {
  if (worker.dead) return;
  worker.dead = true;
  if (active === worker) active = undefined;
  clearTimeout(worker.idle);
  worker.wait?.reject(new Error(reason));
  worker.wait = undefined;
  try {
    // All Python descendants inherit this dedicated POSIX process group.
    if (worker.child.pid) process.kill(-worker.child.pid, "SIGKILL");
    else worker.child.kill("SIGKILL");
  } catch {}
}

function waitReply(worker: Worker, ms: number, signal?: AbortSignal, send?: () => void): Promise<Reply> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      worker.wait = undefined;
    };
    const abort = () => {
      destroy(worker, "CAD workspace cancelled");
    };
    worker.wait = {
      resolve: value => { finish(); resolve(value); },
      reject: err => { finish(); reject(err); },
    };
    timer = setTimeout(() => destroy(worker, "CAD workspace timed out"), ms);
    signal?.addEventListener("abort", abort, {once: true});
    if (signal?.aborted || worker.dead) {
      worker.wait?.reject(new Error("CAD workspace unavailable or cancelled"));
      destroy(worker, "CAD workspace unavailable or cancelled");
      return;
    }
    try { send?.(); } catch { destroy(worker, "CAD workspace dispatch failed"); }
  });
}

function createWorker(req: RuntimeRequest, key: string): Worker {
  const child = spawn(req.python, [path.join(req.workerDirectory, "warm_workspace.py")], {
    cwd: req.project, detached: true, stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, AGENTSCAD_IMPORT_CALL_LOG: "" },
  });
  const worker: Worker = {key, child, busy: true, dead: false, count: 0,
    close: new Promise(resolve => child.once("close", () => resolve()))};
  active = worker;
  if (!exitRegistered) {
    exitRegistered = true;
    process.once("exit", () => { if (active) destroy(active, "Host exited"); });
  }
  child.stderr.on("data", () => {}); // Drain native diagnostics, protocol errors are bounded in replies.
  child.stdin.on("error", () => destroy(worker, "CAD workspace input closed"));
  child.on("error", () => destroy(worker, "CAD workspace failed to start"));
  child.on("close", () => destroy(worker, "CAD workspace exited"));
  const lines = createInterface({input: child.stdout});
  lines.on("line", line => {
    if (worker.dead) return;
    try {
      const reply = JSON.parse(line) as Reply;
      if (!worker.wait || !reply || typeof reply !== "object") throw new Error();
      worker.wait.resolve(reply);
    } catch { destroy(worker, "Invalid CAD workspace reply"); }
  });
  return worker;
}

async function stopAndWait(worker: Worker, reason: string) {
  destroy(worker, reason);
  // Do not allow a killed worker to be reused. Wait for close before cleaning its
  // request directory; the process group was killed synchronously above.
  await worker.close;
}

/** Close the process-scoped worker when a long-lived host shuts down. */
export async function disposeCadWorkspaceRuntime(): Promise<void> {
  if (active) await stopAndWait(active, "CAD workspace host closed");
}


async function cold(req: RuntimeRequest) {
  await execute(req.python, [path.join(req.workerDirectory, "workspace.py"), req.root], {
    cwd: req.project, signal: req.signal,
    env: { ...process.env, AGENTSCAD_IMPORT_CALL_LOG: req.callLog },
  });
}

/** Shared import dispatch. Default/cold behavior is unchanged; warm execution
 * is experimental, local, offline and process-scoped. No replay after dispatch. */
export async function runCadWorkspace(req: RuntimeRequest): Promise<void> {
  req.signal?.throwIfAborted();
  const enabled = req.offlineStep && process.env.AGENTSCAD_STEP_WARM === "1"
    && process.platform !== "win32" && !process.env.VERCEL && !process.env.AWS_LAMBDA_FUNCTION_NAME;
  if (!enabled) return cold(req);
  const key = JSON.stringify([req.python, req.project, req.workerDirectory, req.isolationKey ?? "local"]);
  // One bounded warm worker per host; competing work keeps its original cold path.
  if (active?.busy) return cold(req);
  if (active && active.key !== key) return cold(req);
  let worker = active;
  if (!worker || worker.dead) {
    // Startup failures are safe to fall back from: no request was dispatched.
    try {
      worker = createWorker(req, key);
      const ready = await waitReply(worker, STARTUP_MS, req.signal);
      if (ready.ready !== true || ready.version !== 1) throw new Error("Unsupported CAD workspace protocol");
    } catch {
      if (worker) await stopAndWait(worker, "CAD workspace startup failed");
      req.signal?.throwIfAborted();
      return cold(req);
    }
  }
  worker.busy = true;
  handles(worker, false);
  clearTimeout(worker.idle);
  try {
    const id = nextId++;
    const reply = await waitReply(worker, REQUEST_MS, req.signal,
      () => worker!.child.stdin.write(JSON.stringify({id, root: req.root}) + "\n"));
    if (reply.id !== id || typeof reply.ok !== "boolean") {
      await stopAndWait(worker, "Mismatched CAD workspace reply");
      throw new Error("Mismatched CAD workspace reply");
    }
    worker.count++;
    if (!reply.ok) throw new Error(reply.error ?? "CAD workspace failed");
  } finally {
    if (worker.dead || req.signal?.aborted || worker.count >= MAX_JOBS) {
      await stopAndWait(worker, "CAD workspace retired");
    } else {
      worker.busy = false;
      worker.idle = setTimeout(() => destroy(worker!, "CAD workspace idle"), IDLE_MS);
      worker.idle.unref?.();
      handles(worker, true);
    }
  }
}
