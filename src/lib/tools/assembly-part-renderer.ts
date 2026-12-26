import { createHash } from "crypto";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { collectOpenScadWarnings, renderStl, type ScadExecutionOptions } from "./scad-renderer";
import { validateAssemblySpec } from "../assembly/assembly-spec";
import { usesOpenScadWasm } from "./openscad-backend";
import { resolveWasmConcurrency } from "./openscad-wasm-runtime";
import {
  assemblyRenderKeyFactory,
  defaultAssemblyRendererId,
  sharedAssemblyRenderCache,
  type AssemblyRenderCache,
  type CachedAssemblyPartRender,
} from "./assembly-render-cache";

/** A successful render is not proof that the source honored the selector. */
export interface RenderedAssemblyPart {
  partId: string;
  stl: Buffer;
  sha256: string;
  triangleCount: number;
  diagnostics: string;
}

type RenderPart = typeof renderStl;

const MAX_PART_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_BYTES = 128 * 1024 * 1024;
const RENDER_BUDGET_MESSAGE = "Assembly render exceeds the temporary output budget";
/** Independent native renders run in parallel; each one is a single-threaded process. */
export function defaultNativeRenderConcurrency(): number {
  return Math.min(8, Math.max(4, os.availableParallelism()));
}

/** Checks the finite binary triangle table, not topology or part identity. */
function binaryTriangleCount(stl: Buffer): number {
  if (stl.length < 84) return 0;
  const view = new DataView(stl.buffer, stl.byteOffset, stl.byteLength);
  const count = view.getUint32(80, true);
  if (!count || 84 + count * 50 !== stl.length) return 0;
  for (let i = 0; i < count; i++) {
    const start = 84 + i * 50 + 12;
    for (let j = 0; j < 9; j++) if (!Number.isFinite(view.getFloat32(start + j * 4, true))) return 0;
  }
  return count;
}

/**
 * An injected renderer may keep state or expect one call at a time, so it stays
 * serial unless the caller asks for a limit. Native uses `AGENTSCAD_RENDER_CONCURRENCY`
 * or `defaultNativeRenderConcurrency()`. The WASM warm worker pool uses
 * `resolveWasmConcurrency()` (capped at 1 in ephemeral serverless runtimes).
 */
export function resolveMaxConcurrency(requested: number | undefined, partCount: number, usesInjectedRenderer: boolean): number {
  const bounded = (value: number) => Math.max(1, Math.min(partCount, Math.floor(value)));
  if (requested !== undefined) return Number.isFinite(requested) && requested >= 1 ? bounded(requested) : 1;
  if (usesInjectedRenderer) return 1;
  if (usesOpenScadWasm()) return bounded(resolveWasmConcurrency());
  const configured = Number(process.env.AGENTSCAD_RENDER_CONCURRENCY);
  return Number.isFinite(configured) && configured >= 1 ? bounded(configured) : bounded(defaultNativeRenderConcurrency());
}

/** Counts every part already held in memory, rendered or reused. */
export function exceedsRenderBudget(totalBytesBefore: number, partBytes: number): boolean {
  return partBytes > MAX_PART_BYTES || totalBytesBefore + partBytes > MAX_TOTAL_BYTES;
}

type Outcome =
  | { status: "rendered"; value: RenderedAssemblyPart }
  | { status: "failed"; error: unknown }
  | { status: "skipped" };

/** Render into a private workspace; publish nothing unless every part succeeds. */
export async function renderAssemblyParts(input: {
  scadSource: string;
  parts: Array<{ partId: string; selector: string }>;
  /** Evaluated by OpenSCAD, so motion observations come from regenerated geometry. */
  parameters?: Record<string, number | string | boolean>;
  options?: ScadExecutionOptions;
  render?: RenderPart;
  /**
   * Maximum native renders in flight. Defaults to serial for an injected
   * renderer and for the WASM backend; an explicit value overrides both.
   */
  maxConcurrency?: number;
  /**
   * Reuse of identical renders. Defaults to the shared cache for the real
   * renderer and to no cache for an injected one; `false` always renders.
   */
  cache?: AssemblyRenderCache | false;
}): Promise<RenderedAssemblyPart[]> {
  if (!input.scadSource.trim()) throw new Error("Assembly source is empty");
  if (input.parts.length < 1 || input.parts.length > 64) throw new Error("Expected 1 to 64 parts");
  const validId = (id: string) => /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(id);
  if (new Set(input.parts.map(part => part.partId)).size !== input.parts.length || new Set(input.parts.map(part => part.selector)).size !== input.parts.length || input.parts.some(part => !validId(part.partId) || !validId(part.selector))) {
    throw new Error("Part IDs and selectors must be unique identifiers");
  }

  // All cache misses share one source write. A fully cached assembly needs no files.
  let workspace: string | undefined;
  let sourceReady: Promise<string> | undefined;
  async function writeSource() {
    workspace = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-assembly-"));
    const sourcePath = path.join(workspace, "assembly.scad");
    await fs.writeFile(sourcePath, input.scadSource, "utf8");
    return sourcePath;
  }
  const render = input.render ?? renderStl;
  const cache = input.cache === false ? null : input.cache ?? (input.render ? null : sharedAssemblyRenderCache());
  // A mock's output must never be served to the real renderer.
  input.options?.signal?.throwIfAborted();
  const keyFor = cache
    ? assemblyRenderKeyFactory(input.scadSource, input.render ? "injected" : await defaultAssemblyRendererId())
    : null;
  const limit = resolveMaxConcurrency(input.maxConcurrency, input.parts.length, input.render !== undefined);
  let totalBytes = 0;
  const renderOne = async ({ partId, selector }: { partId: string; selector: string }): Promise<RenderedAssemblyPart> => {
    input.options?.signal?.throwIfAborted();
    const definitions = { ...input.parameters, agentscad_part: selector };
    const key = keyFor?.(definitions);
    const cached = key ? cache!.get(key) : null;
    if (cached) {
      if (exceedsRenderBudget(totalBytes, cached.stl.length)) throw new Error(RENDER_BUDGET_MESSAGE);
      totalBytes += cached.stl.length;
      return { partId, ...cached };
    }
    const sourcePath = await (sourceReady ??= writeSource());
    input.options?.signal?.throwIfAborted();
    const outputPath = path.join(path.dirname(sourcePath), `${partId}.stl`);
    const diagnostics = await render(sourcePath, outputPath, definitions, input.options)
      .catch((error: unknown) => {
        if (error instanceof Error && /top level object is empty|produced an empty STL/i.test(error.message)) {
          throw new Error(`Part ${partId} (selector ${selector}) produced an empty STL.`, { cause: error });
        }
        throw error;
      });
    const degraded = collectOpenScadWarnings(diagnostics).find(line => /^ERROR\b/i.test(line) || /(?:can.t open (?:include|library|file)|unknown module)/i.test(line));
    if (degraded) throw new Error(`Part ${partId} has an incomplete OpenSCAD render: ${degraded}`);
    // Checked before the read so a runaway part never reaches memory.
    const size = (await fs.stat(outputPath)).size;
    if (exceedsRenderBudget(totalBytes, size)) throw new Error(RENDER_BUDGET_MESSAGE);
    totalBytes += size;
    const stl = await fs.readFile(outputPath);
    const triangleCount = binaryTriangleCount(stl);
    if (!triangleCount) throw new Error(`Part ${partId} rendered an empty or invalid STL`);
    const value: CachedAssemblyPartRender = { stl, sha256: createHash("sha256").update(stl).digest("hex"), triangleCount, diagnostics };
    if (key) cache!.set(key, value);
    return { partId, ...value };
  };
  try {
    const outcomes: Outcome[] = new Array(input.parts.length);
    let nextIndex = 0;
    let failed = false;
    const worker = async () => {
      while (nextIndex < input.parts.length) {
        const index = nextIndex;
        nextIndex += 1;
        // Parts are taken in order, so a skipped part always follows a failure.
        if (failed) {
          outcomes[index] = { status: "skipped" };
          continue;
        }
        try {
          outcomes[index] = { status: "rendered", value: await renderOne(input.parts[index]) };
        } catch (error) {
          failed = true;
          outcomes[index] = { status: "failed", error };
        }
      }
    };
    await Promise.all(Array.from({ length: limit }, () => worker()));
    // Same contract as a serial pass: the lowest failing part decides the error.
    const parts: RenderedAssemblyPart[] = [];
    for (const outcome of outcomes) {
      if (outcome.status === "failed") throw outcome.error;
      if (outcome.status === "rendered") parts.push(outcome.value);
    }
    return parts;
  } finally {
    if (workspace) await fs.rm(workspace, { recursive: true, force: true });
  }
}

/** Purchased parts are listed separately: they cannot be rendered from this source. */
export async function renderAssemblySpecParts(scadSource: string, spec: unknown, options?: ScadExecutionOptions) {
  const parsed = validateAssemblySpec(spec);
  if (!parsed.success) throw new Error(`Invalid assembly specification: ${parsed.error.message}`);
  const generated = parsed.data.parts.filter(part => part.source === "generated");
  const purchasedPartIds = parsed.data.parts.filter(part => part.source === "purchased").map(part => part.id);
  const parts = generated.length === 0 ? [] : await renderAssemblyParts({
    scadSource,
    parts: generated.map(part => ({ partId: part.id, selector: part.selector })),
    parameters: { agentscad_pose: false },
    options,
  });
  return { parts, purchasedPartIds };
}
