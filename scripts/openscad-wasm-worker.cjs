"use strict";

// Warm sandboxed OpenSCAD WASM worker: compiles openscad.js + its embedded
// WebAssembly.Module once at startup, then runs each render job inside a fresh
// vm.Context + fresh WebAssembly.Instance under the preloaded fs sandbox.
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const vm = require("node:vm");

const rawMaxJobs = Number(process.env.AGENTSCAD_WASM_MAX_JOBS_PER_WORKER ?? 64);
const MAX_JOBS_PER_WORKER =
  Number.isInteger(rawMaxJobs) && rawMaxJobs >= 1 && rawMaxJobs <= 1000
    ? rawMaxJobs
    : 64;
const workerRootEnv = process.env.AGENTSCAD_WASM_WORKER_ROOT;
const runtimeEnv = process.env.AGENTSCAD_WASM_RUNTIME_PATH;

if (!workerRootEnv || !runtimeEnv) {
  process.stderr.write("Missing AGENTSCAD_WASM_WORKER_ROOT or AGENTSCAD_WASM_RUNTIME_PATH\n");
  process.exit(2);
}

const workerRoot = path.resolve(workerRootEnv);
const runtimePath = path.resolve(runtimeEnv);
const runtimeDir = path.dirname(runtimePath);

const rawCode = fs.readFileSync(runtimePath, "utf8");
const wasmMatch = rawCode.match(/base64Decode\("([A-Za-z0-9+/=]+)"\)/);
if (!wasmMatch) {
  process.stderr.write("Failed to extract embedded OpenSCAD WASM binary\n");
  process.exit(2);
}
const moduleInitPat = 'var Module=typeof Module!="undefined"?Module:{};';
if (!rawCode.includes(moduleInitPat)) {
  process.stderr.write("Unexpected OpenSCAD WASM Module initialization prelude\n");
  process.exit(2);
}

const compiledWasm = new WebAssembly.Module(Buffer.from(wasmMatch[1], "base64"));
const strippedCode = rawCode
  .replace(/^#![^\n]*\n/, "")
  .replace(moduleInitPat, "var Module=__scadModule;")
  .replace(/base64Decode\("[A-Za-z0-9+/=]+"\)/, "new Uint8Array(0)");
const compiledScript = new vm.Script(strippedCode, { filename: runtimePath });

function sendMessage(msg, onFlush) {
  process.stdout.write(`${JSON.stringify(msg)}\n`, onFlush);
}

function isInsideWorkerRoot(targetPath) {
  const resolved = path.resolve(targetPath);
  return resolved.startsWith(`${workerRoot}${path.sep}`);
}

function runJob(job) {
  const args = Array.isArray(job.args) ? job.args.map(String) : [];
  const inFile = String(job.inFile);
  const outFile = String(job.outFile);

  if (!isInsideWorkerRoot(inFile) || !isInsideWorkerRoot(outFile)) {
    return Promise.resolve({
      code: 1,
      stderr: "OpenSCAD WASM worker rejected job path outside worker root",
    });
  }

  return new Promise((resolve) => {
    const outLines = [];
    const errLines = [];
    let settled = false;

    const finish = (code) => {
      if (settled) return;
      settled = true;
      const stderr = errLines.join("\n").trim().slice(-4000);
      resolve({ code: typeof code === "number" ? code : 1, stderr });
    };

    const appendStream = (bucket, chunk) => {
      const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      if (text) bucket.push(text.replace(/\r?\n$/, ""));
    };

    // Wrap fs so Emscripten NODERAWFS fd 1/2 writes cannot corrupt NDJSON stdout.
    const sandboxFs = Object.create(fs);
    sandboxFs.writeSync = function wrappedWriteSync(fd, buffer, offset, length, position) {
      if (fd === 1 || fd === 2) {
        const target = fd === 1 ? outLines : errLines;
        if (typeof buffer === "string") {
          appendStream(target, buffer);
          return Buffer.byteLength(buffer);
        }
        const off = offset ?? 0;
        const len = length ?? buffer.length - off;
        appendStream(target, Buffer.from(buffer.buffer, buffer.byteOffset + off, len));
        return len;
      }
      return fs.writeSync(fd, buffer, offset, length, position);
    };

    const sandboxRequire = (id) => {
      if (id === "fs" || id === "node:fs") return sandboxFs;
      return require(id);
    };

    const fullArgs = [...args, "--export-format", "binstl", "-o", outFile, inFile];
    const fakeProcess = Object.create(process);
    fakeProcess.argv = [process.execPath, runtimePath, ...fullArgs];
    fakeProcess.on = () => fakeProcess;
    fakeProcess.exit = (code) => finish(code ?? 0);

    const sandboxConsole = {
      log: (...parts) => appendStream(outLines, parts.join(" ")),
      info: (...parts) => appendStream(outLines, parts.join(" ")),
      warn: (...parts) => appendStream(errLines, parts.join(" ")),
      error: (...parts) => appendStream(errLines, parts.join(" ")),
      debug: () => {},
    };

    const __scadModule = {
      noInitialRun: true,
      noExitRuntime: true,
      instantiateWasm(info, receiveInstance) {
        const instance = new WebAssembly.Instance(compiledWasm, info);
        receiveInstance(instance, compiledWasm);
        return instance.exports;
      },
      print: (text) => appendStream(outLines, text),
      printErr: (text) => appendStream(errLines, text),
      onAbort: (what) => appendStream(errLines, String(what)),
      onRuntimeInitialized() {
        try {
          const code = __scadModule.callMain(fullArgs);
          finish(code ?? 0);
        } catch (err) {
          if (err && typeof err.status === "number") {
            finish(err.status);
          } else {
            appendStream(errLines, err instanceof Error ? err.message : String(err));
            finish(1);
          }
        }
      },
    };

    const sandbox = {
      __scadModule,
      require: sandboxRequire,
      process: fakeProcess,
      Buffer,
      console: sandboxConsole,
      performance,
      crypto: globalThis.crypto,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      URL,
      TextDecoder,
      TextEncoder,
      WebAssembly,
      Uint8Array,
      Int8Array,
      Uint16Array,
      Int16Array,
      Uint32Array,
      Int32Array,
      Float32Array,
      Float64Array,
      ArrayBuffer,
      DataView,
      BigInt64Array,
      BigUint64Array,
      __filename: runtimePath,
      __dirname: runtimeDir,
    };
    sandbox.global = sandbox;
    sandbox.globalThis = sandbox;

    try {
      vm.createContext(sandbox);
      compiledScript.runInContext(sandbox);
    } catch (err) {
      appendStream(errLines, err instanceof Error ? err.message : String(err));
      finish(1);
    }
  });
}

let jobsCompleted = 0;
let queue = Promise.resolve();

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  queue = queue.then(async () => {
    let job;
    try {
      job = JSON.parse(trimmed);
    } catch (err) {
      sendMessage({ id: null, code: 1, stderr: `Invalid worker payload: ${String(err)}` });
      return;
    }
    const res = await runJob(job);
    jobsCompleted += 1;
    const retiring = jobsCompleted >= MAX_JOBS_PER_WORKER;
    sendMessage(
      { type: "result", id: job.id, code: res.code, stderr: res.stderr },
      retiring ? () => rl.close() : undefined
    );
  });
});

rl.on("close", () => {
  queue.then(() => process.exit(0));
});

sendMessage({ type: "ready" });
