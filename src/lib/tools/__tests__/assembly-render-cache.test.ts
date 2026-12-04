import { describe, expect, test } from "bun:test";
import {
  ASSEMBLY_RENDER_CACHE_SCHEMA,
  assemblyRenderCacheKey,
  createAssemblyRenderCache,
  type CachedAssemblyPartRender,
} from "../assembly-render-cache";

const entry = (bytes: number, fill = 1): CachedAssemblyPartRender => ({
  stl: Buffer.alloc(bytes, fill),
  sha256: "a".repeat(64),
  triangleCount: 1,
  diagnostics: "",
});

describe("assembly render cache keys", () => {
  const base = { scadSource: "cube(1);", parameters: { agentscad_part: "crank", motion_angle: 0 }, renderer: "native|openscad" };

  test("identical renders share a key regardless of parameter order", () => {
    const a = assemblyRenderCacheKey(base);
    const b = assemblyRenderCacheKey({ ...base, parameters: { motion_angle: 0, agentscad_part: "crank" } });
    expect(a).toBe(b);
    expect(a.startsWith(ASSEMBLY_RENDER_CACHE_SCHEMA)).toBe(false);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  test("source, definitions, selector and renderer each change the key", () => {
    const baseKey = assemblyRenderCacheKey(base);
    expect(assemblyRenderCacheKey({ ...base, scadSource: "cube(2);" })).not.toBe(baseKey);
    expect(assemblyRenderCacheKey({ ...base, parameters: { ...base.parameters, motion_angle: 40 } })).not.toBe(baseKey);
    expect(assemblyRenderCacheKey({ ...base, parameters: { ...base.parameters, agentscad_part: "rod" } })).not.toBe(baseKey);
    expect(assemblyRenderCacheKey({ ...base, renderer: "wasm" })).not.toBe(baseKey);
  });

  test("definitions that OpenSCAD would ignore do not change the key", () => {
    // getOpenScadDefinitionEntries drops non-finite numbers, non-primitive values and invalid identifiers.
    const noisy = { ...base.parameters, ignored: Number.NaN, nested: { a: 1 }, "not-an-identifier": 1 };
    expect(assemblyRenderCacheKey({ ...base, parameters: noisy })).toBe(assemblyRenderCacheKey(base));
  });
});

describe("assembly render cache bounds", () => {
  test("returns a copy so later callers cannot mutate a shared buffer", () => {
    const cache = createAssemblyRenderCache();
    const value = entry(8);
    cache.set("k", value);
    const first = cache.get("k");
    expect(first).not.toBeNull();
    first!.stl.writeUInt8(9, 0);
    expect(cache.get("k")!.stl.readUInt8(0)).toBe(1);
    expect(value.stl.readUInt8(0)).toBe(1);
  });

  test("evicts the least recently used entry once the entry limit is exceeded", () => {
    const cache = createAssemblyRenderCache({ maxEntries: 2 });
    cache.set("a", entry(8));
    cache.set("b", entry(8));
    expect(cache.get("a")).not.toBeNull();
    cache.set("c", entry(8));
    expect(cache.get("b")).toBeNull();
    expect(cache.get("a")).not.toBeNull();
    expect(cache.get("c")).not.toBeNull();
    expect(cache.size).toBe(2);
  });

  test("evicts oldest entries to stay inside the byte budget and refuses a single oversized entry", () => {
    const cache = createAssemblyRenderCache({ maxBytes: 20 });
    cache.set("a", entry(8));
    cache.set("b", entry(8));
    cache.set("c", entry(8));
    expect(cache.get("a")).toBeNull();
    expect(cache.get("b")).not.toBeNull();
    expect(cache.get("c")).not.toBeNull();
    expect(cache.bytes).toBe(16);
    cache.set("huge", entry(64));
    expect(cache.get("huge")).toBeNull();
    expect(cache.bytes).toBe(16);
  });

  test("an empty cache reports zero entries and zero bytes", () => {
    const cache = createAssemblyRenderCache();
    expect(cache.size).toBe(0);
    expect(cache.bytes).toBe(0);
    expect(cache.get("missing")).toBeNull();
  });
});
