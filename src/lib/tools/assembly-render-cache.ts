import { createHash } from "crypto";
import { getOpenScadDefinitionEntries } from "./scad-definitions";
import { createAssemblyPartKeyBuilder } from "./scad-part-deps";
import { resolveCsgBackend, usesOpenScadWasm } from "./openscad-backend";
import { resolveOpenScadDaemonPath, shouldUseOpenScadDaemon } from "./openscad-daemon-runtime";
import { resolveOpenScadLibraryPaths } from "./scad-library-resolver";

/**
 * A rendered assembly part is a pure function of the OpenSCAD source, the
 * `-D` definitions and the renderer. Identical inputs can therefore reuse an
 * earlier result instead of paying for another native process.
 */
export interface CachedAssemblyPartRender {
  stl: Buffer;
  sha256: string;
  triangleCount: number;
  diagnostics: string;
}

export interface AssemblyRenderCache {
  /** Returns a private copy of the cached render, or null when absent. */
  get(key: string): CachedAssemblyPartRender | null;
  set(key: string, value: CachedAssemblyPartRender): void;
  readonly size: number;
  readonly bytes: number;
}

export const ASSEMBLY_RENDER_CACHE_SCHEMA = "assembly-part-render/v1";

const DEFAULT_MAX_ENTRIES = 512;
const DEFAULT_MAX_BYTES = 96 * 1024 * 1024;

/**
 * Identifies everything outside the source that changes what OpenSCAD
 * produces: the backend, the binary and the library search path it is given.
 * Resolved per call, because installing a managed library mid-process changes
 * the result for an unchanged source. A schema bump invalidates entries
 * written by an older key layout.
 */
export async function defaultAssemblyRendererId(): Promise<string> {
  const wasm = usesOpenScadWasm();
  const libraries = wasm ? [] : await resolveOpenScadLibraryPaths();
  const runtimeId = wasm
    ? "wasm"
    : shouldUseOpenScadDaemon()
      ? `daemon:${resolveOpenScadDaemonPath()}`
      : process.env.OPENSCAD_BIN || "openscad";
  return [wasm ? "wasm" : "native", resolveCsgBackend(), runtimeId, ...libraries].join("|");
}

/**
 * Keys only what OpenSCAD receives: the source, the definitions it actually
 * passes (`getOpenScadDefinitionEntries` drops everything it would ignore) and
 * the renderer. Definition order does not matter.
 */
export function assemblyRenderCacheKey(input: {
  scadSource: string;
  parameters?: Record<string, unknown>;
  renderer: string;
}): string {
  return assemblyRenderKeyFactory(input.scadSource, input.renderer)(input.parameters);
}

/**
 * Hash the shared source once, even when an assembly has dozens of selectors.
 * When `scadSource` is a recognized `agentscad_part` dispatch assembly, each
 * selector is keyed by its transitive dependency closure instead of the full
 * source and unrelated `-D` parameters, enabling sound incremental rebuilds.
 */
export function assemblyRenderKeyFactory(scadSource: string, renderer: string) {
  const partKeyBuilder = createAssemblyPartKeyBuilder(scadSource, renderer);
  let fallbackPrefix: string | null = null;
  return (parameters?: Record<string, unknown>) => {
    const depKey = partKeyBuilder.keyFor(parameters);
    if (depKey !== null) return depKey;
    if (fallbackPrefix === null) {
      const sourceHash = createHash("sha256").update(scadSource).digest("hex");
      fallbackPrefix = `${ASSEMBLY_RENDER_CACHE_SCHEMA}\n${renderer}\n${sourceHash}\n`;
    }
    const definitions = getOpenScadDefinitionEntries(parameters)
      .map(([key, value]) => `${key}=${value}`)
      .sort()
      .join("\n");
    return createHash("sha256").update(fallbackPrefix).update(definitions).digest("hex");
  };
}

/** Bounded least-recently-used cache; entries are copied in and out. */
export function createAssemblyRenderCache(options: { maxEntries?: number; maxBytes?: number } = {}): AssemblyRenderCache {
  const maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_MAX_ENTRIES));
  const maxBytes = Math.max(1, Math.floor(options.maxBytes ?? DEFAULT_MAX_BYTES));
  const entries = new Map<string, CachedAssemblyPartRender>();
  let bytes = 0;
  return {
    get(key) {
      const value = entries.get(key);
      if (!value) return null;
      entries.delete(key);
      entries.set(key, value);
      return { ...value, stl: Buffer.from(value.stl) };
    },
    set(key, value) {
      if (value.stl.length > maxBytes) return;
      const previous = entries.get(key);
      if (previous) {
        entries.delete(key);
        bytes -= previous.stl.length;
      }
      entries.set(key, { ...value, stl: Buffer.from(value.stl) });
      bytes += value.stl.length;
      while (entries.size > maxEntries || bytes > maxBytes) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        bytes -= entries.get(oldest)!.stl.length;
        entries.delete(oldest);
      }
    },
    get size() {
      return entries.size;
    },
    get bytes() {
      return bytes;
    },
  };
}

let shared: AssemblyRenderCache | null | undefined;

/**
 * Process-wide cache for the real renderer. `AGENTSCAD_RENDER_CACHE=0` turns
 * it off; `AGENTSCAD_RENDER_CACHE_MB` overrides the byte budget.
 */
export function sharedAssemblyRenderCache(): AssemblyRenderCache | null {
  if (shared !== undefined) return shared;
  const flag = process.env.AGENTSCAD_RENDER_CACHE?.trim().toLowerCase();
  if (flag === "0" || flag === "false" || flag === "off") {
    shared = null;
    return shared;
  }
  const megabytes = Number(process.env.AGENTSCAD_RENDER_CACHE_MB);
  shared = createAssemblyRenderCache(
    Number.isFinite(megabytes) && megabytes > 0 ? { maxBytes: Math.floor(megabytes * 1024 * 1024) } : {},
  );
  return shared;
}
