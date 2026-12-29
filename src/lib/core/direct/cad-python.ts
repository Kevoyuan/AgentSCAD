import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { AgentScadError, type OperationContext } from "../contracts";

export function resolveCadPython(env: NodeJS.ProcessEnv = process.env) {
  return env.AGENTSCAD_CAD_PYTHON?.trim() || path.join(os.homedir(),
    ".local/share/agentscad/.agentscad/python", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
}

export function resolveStepRuntimeScript(name: string) {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(dir, path.basename(dir) === "dist" ? "../runtime/step" : "../../../../bench/cadgenbench", name);
}

export async function runDrawingWorker(args: string[], ctx: Pick<OperationContext, "signal" | "timeoutMs" | "env">): Promise<unknown> {
  return runDrawingScript("drawing_generate.py", args, ctx);
}

export async function runDrawingScript(name: "drawing_generate.py" | "drawing_verify.py",
  args: string[], ctx: Pick<OperationContext, "signal" | "timeoutMs" | "env">): Promise<unknown> {
  const env = { ...process.env, ...ctx.env };
  const script = resolveStepRuntimeScript(name);
  await access(script).catch(cause => {
    throw new AgentScadError({ code: "MISSING_DEPENDENCY", stage: "runtime", message: "Missing " + name + ".", cause });
  });
  const timeout = Math.min(ctx.timeoutMs ?? 120_000, 120_000);
  let stdout: string;
  try {
    ({ stdout } = await promisify(execFile)(resolveCadPython(env), [script, ...args], {
      env, shell: false, windowsHide: true, signal: ctx.signal, timeout, maxBuffer: 16 * 1024 * 1024, encoding: "utf8",
    }));
  } catch (cause) {
    ctx.signal?.throwIfAborted();
    const e = cause as NodeJS.ErrnoException & { stderr?: string; killed?: boolean };
    if (["ENOENT", "EACCES"].includes(e.code ?? "") || /ImportError|ModuleNotFoundError/.test(e.stderr ?? "")) {
      throw new AgentScadError({ code: "MISSING_DEPENDENCY", stage: "runtime", recoverable: true, cause,
        message: "Drawing requires CAD Python with build123d and OCP.HLRBRep, plus ezdxf for DXF. Check AGENTSCAD_CAD_PYTHON." });
    }
    const expired = e.killed && e.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
    throw new AgentScadError({ code: expired ? "TIMEOUT" : "CHECKER_FAILED", stage: "drawing", cause,
      message: expired ? `Drawing worker exceeded ${timeout} ms.` : "Drawing worker failed or exceeded its output budget." });
  }
  return parseDrawingWorkerOutput(stdout);
}

export function parseDrawingWorkerOutput(stdout: string): unknown {
  try {
    return JSON.parse(stdout);
  } catch (cause) {
    throw new AgentScadError({ code: "CHECKER_FAILED", stage: "drawing", message: "Malformed drawing worker output.", cause });
  }
}
