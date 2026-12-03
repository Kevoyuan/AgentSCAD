#!/usr/bin/env bun
/** Verify an assembly archive, with optional measurement and source replay. */
import { readFile } from "node:fs/promises";
import {
  AssemblyBundleVerificationError,
  readVerifiedAssemblyBundle,
} from "../../src/lib/assembly/verify-assembly-bundle";
import { GearRemeasurementMismatch } from "../../src/lib/assembly/remeasure-gear-evidence";

async function main() {
  const [file, ...options] = process.argv.slice(2);
  const wasmReplay = options.includes("--rerender-gear");
  const nativeReplay = options.includes("--rerender-gear-native");
  if (!file || file.startsWith("--") || new Set(options).size !== options.length ||
      (wasmReplay && nativeReplay) || options.some(option =>
        option !== "--remeasure-gear" && option !== "--rerender-gear" && option !== "--rerender-gear-native")) {
    console.error("Usage: bun run cad:assembly:verify path/to/assembly.zip [--remeasure-gear] [--rerender-gear | --rerender-gear-native]");
    process.exitCode = 2;
    return;
  }
  try {
    const archive = readVerifiedAssemblyBundle(await readFile(file), { remeasureGear: options.includes("--remeasure-gear") });
    const result = archive.verification;
    const gearRerender = wasmReplay || nativeReplay
      ? await (await import("../../src/lib/assembly/rerender-gear-evidence")).rerenderVerifiedGearEvidence(archive, {
        backend: nativeReplay ? "native" : "wasm",
      })
      : undefined;
    const fail = gearRerender?.status === "FAIL";
    console.log(JSON.stringify({ ...result, status: fail ? "FAIL" : result.status,
      ...(gearRerender && { gearRerender }),
    }, null, 2));
    if (fail) process.exitCode = 1;
    else if (result.gearRemeasurement?.status === "NOT_RUN" || gearRerender?.status === "NOT_RUN") process.exitCode = 3;
  } catch (error) {
    const known = error instanceof AssemblyBundleVerificationError;
    console.error(JSON.stringify({
      status: "FAIL",
      code: known ? error.code : error instanceof GearRemeasurementMismatch ? "GEAR_RERENDER_BINDING_MISMATCH" : "READ_FAILED",
      reason: error instanceof Error ? error.message : "Unable to read or verify archive",
    }, null, 2));
    process.exitCode = 1;
  }
}
await main();
