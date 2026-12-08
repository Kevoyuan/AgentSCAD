import { describe, expect, test } from "bun:test";
import fs from "fs/promises";
import { renderAssemblyParts, renderAssemblySpecParts, resolveMaxConcurrency, defaultNativeRenderConcurrency, exceedsRenderBudget } from "../assembly-part-renderer";
import { resolveWasmConcurrency } from "../openscad-wasm-runtime";
import { createAssemblyRenderCache, assemblyRenderCacheKey, defaultAssemblyRendererId } from "../assembly-render-cache";

const stl = Buffer.alloc(134);
stl.writeUInt32LE(1, 80);
stl.writeFloatLE(1, 108);
stl.writeFloatLE(1, 124);

describe("isolated assembly part rendering", () => {
  test("selects each unique part without publishing to the job artifact directory", async () => {
    const selectors: unknown[] = [];
    let sourcePath = "";
    const parts = await renderAssemblyParts({
      scadSource: 'agentscad_part=""; cube(1);', parts: [{ partId: "base", selector: "base_selector" }, { partId: "arm", selector: "arm_selector" }],
      parameters: { motion_angle: 90, agentscad_part: "ignored_override" },
      render: async (source, output, definitions) => {
        sourcePath = source;
        selectors.push(definitions?.agentscad_part);
        expect(definitions?.motion_angle).toBe(90);
        await fs.writeFile(output, stl);
        return "";
      },
    });
    expect(selectors).toEqual(["base_selector", "arm_selector"]);
    expect(parts.map(part => part.partId)).toEqual(["base", "arm"]);
    expect(parts[0].triangleCount).toBe(1);
    expect(await fs.stat(sourcePath).then(() => true, () => false)).toBe(false);
  });

  test("rejects invalid identifiers and incomplete renders", async () => {
    await expect(renderAssemblyParts({ scadSource: "cube(1);", parts: [{ partId: "../escape", selector: "a" }] })).rejects.toThrow();
    await expect(renderAssemblyParts({ scadSource: "cube(1);", parts: [{ partId: "a", selector: "a" }, { partId: "a", selector: "b" }] })).rejects.toThrow();
    await expect(renderAssemblyParts({ scadSource: "cube(1);", parts: [{ partId: "a", selector: "a" }], render: async (_source, output) => {
      await fs.writeFile(output, "");
      return "";
    } })).rejects.toThrow("empty or invalid STL");
    await expect(renderAssemblyParts({ scadSource: "cube(1);", parts: [{ partId: "a", selector: "a" }], render: async (_source, output) => {
      await fs.writeFile(output, "solid x\n facet normal 0 0 1\n endfacet\nendsolid x\n");
      return "";
    } })).rejects.toThrow("empty or invalid STL");
    await expect(renderAssemblyParts({
      scadSource: "cube(1);",
      parts: [{ partId: "guide_front", selector: "guide" }],
      render: async () => { throw new Error("OpenSCAD failed: current top level object is empty."); },
    })).rejects.toThrow("Part guide_front (selector guide) produced an empty STL.");
  });

  test("rejects malformed contracts before running OpenSCAD", async () => {
    await expect(renderAssemblySpecParts("cube(1);", { parts: [] })).rejects.toThrow("Invalid assembly specification");
  });
  test("rejects explicit degraded compile diagnostics without blocking unrelated warnings", async () => {
    const render = (diagnostics: string) => async (_source: string, output: string) => {
      await fs.writeFile(output, stl);
      return diagnostics;
    };
    const input = { scadSource: "cube(1);", parts: [{ partId: "a", selector: "a" }] };
    for (const diagnostic of ["WARNING: Can't open include file 'missing.scad'.", "WARNING: Ignoring unknown module 'missing'", "ERROR: Parser error"]) {
      await expect(renderAssemblyParts({ ...input, render: render(diagnostic) })).rejects.toThrow("incomplete OpenSCAD render");
    }
    expect(await renderAssemblyParts({ ...input, render: render("WARNING: benign diagnostic") })).toHaveLength(1);
  });
});

describe("assembly part render reuse", () => {
  const countingRender = () => {
    const calls: Array<Record<string, unknown> | undefined> = [];
    const render = async (_source: string, output: string, definitions?: Record<string, unknown>) => {
      calls.push(definitions);
      await fs.writeFile(output, stl);
      return "";
    };
    return { calls, render };
  };
  const input = { scadSource: "cube(1);", parts: [{ partId: "crank", selector: "crank" }, { partId: "rod", selector: "rod" }] };

  test("an identical source, definition set and selector is rendered once", async () => {
    const { calls, render } = countingRender();
    const cache = createAssemblyRenderCache();
    const first = await renderAssemblyParts({ ...input, parameters: { motion_angle: 40 }, render, cache });
    const second = await renderAssemblyParts({ ...input, parameters: { motion_angle: 40 }, render, cache });
    expect(calls).toHaveLength(2);
    expect(second.map(part => part.sha256)).toEqual(first.map(part => part.sha256));
    expect(second[0].stl.equals(first[0].stl)).toBe(true);
    expect(second[0].stl).not.toBe(first[0].stl);
  });

  test("a different source or definition value is rendered again", async () => {
    const { calls, render } = countingRender();
    const cache = createAssemblyRenderCache();
    await renderAssemblyParts({ ...input, parameters: { motion_angle: 0 }, render, cache });
    await renderAssemblyParts({ ...input, parameters: { motion_angle: 40 }, render, cache });
    await renderAssemblyParts({ ...input, scadSource: "cube(2);", parameters: { motion_angle: 40 }, render, cache });
    expect(calls).toHaveLength(6);
  });

  test("a failed or degraded render is never reused", async () => {
    let attempts = 0;
    const render = async (_source: string, output: string) => {
      attempts += 1;
      if (attempts === 1) throw new Error("OpenSCAD failed: current top level object is empty.");
      await fs.writeFile(output, stl);
      return "";
    };
    const cache = createAssemblyRenderCache();
    await expect(renderAssemblyParts({ ...input, render, cache })).rejects.toThrow("produced an empty STL");
    expect(await renderAssemblyParts({ ...input, render, cache })).toHaveLength(2);
    expect(attempts).toBe(3);
  });

  test("cache: false keeps every call on the renderer", async () => {
    const { calls, render } = countingRender();
    await renderAssemblyParts({ ...input, render, cache: false });
    await renderAssemblyParts({ ...input, render, cache: false });
    expect(calls).toHaveLength(4);
  });

  test("an injected renderer is not cached unless a cache is passed explicitly", async () => {
    const { calls, render } = countingRender();
    await renderAssemblyParts({ ...input, render });
    await renderAssemblyParts({ ...input, render });
    expect(calls).toHaveLength(4);
  });

  test("an injected renderer's output is never reachable by the real renderer", async () => {
    const { render } = countingRender();
    const cache = createAssemblyRenderCache();
    await renderAssemblyParts({ ...input, render, cache });
    const parameters = { agentscad_part: "crank" };
    expect(cache.get(assemblyRenderCacheKey({ scadSource: input.scadSource, parameters, renderer: "injected" }))).not.toBeNull();
    expect(cache.get(assemblyRenderCacheKey({ scadSource: input.scadSource, parameters, renderer: await defaultAssemblyRendererId() }))).toBeNull();
  });

  test("refuses an oversized part before reading it into memory", async () => {
    await expect(renderAssemblyParts({
      ...input,
      render: async (_source, output) => {
        await fs.writeFile(output, Buffer.alloc(64 * 1024 * 1024 + 1));
        return "";
      },
    })).rejects.toThrow("Assembly render exceeds the temporary output budget");
  });

  test("the byte budget rejects an oversized part or a total above 128 MB", () => {
    const mb = 1024 * 1024;
    expect(exceedsRenderBudget(0, 64 * mb)).toBe(false);
    expect(exceedsRenderBudget(0, 64 * mb + 1)).toBe(true);
    expect(exceedsRenderBudget(128 * mb - 1, 1)).toBe(false);
    expect(exceedsRenderBudget(128 * mb, 1)).toBe(true);
  });
});

describe("assembly part render concurrency", () => {
  const parts = [{ partId: "a", selector: "a" }, { partId: "b", selector: "b" }, { partId: "c", selector: "c" }, { partId: "d", selector: "d" }];

  test("independent parts render concurrently up to the limit and keep input order", async () => {
    let inFlight = 0;
    let peak = 0;
    const started: string[] = [];
    const rendered = await renderAssemblyParts({
      scadSource: "cube(1);", parts, maxConcurrency: 2,
      render: async (_source, output, definitions) => {
        started.push(String(definitions?.agentscad_part));
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise(resolve => setTimeout(resolve, 20));
        inFlight -= 1;
        await fs.writeFile(output, stl);
        return "";
      },
    });
    expect(peak).toBe(2);
    expect(started).toEqual(["a", "b", "c", "d"]);
    expect(rendered.map(part => part.partId)).toEqual(["a", "b", "c", "d"]);
  });

  test("an injected renderer stays serial unless a limit is requested", async () => {
    let inFlight = 0;
    let peak = 0;
    await renderAssemblyParts({
      scadSource: "cube(1);", parts,
      render: async (_source, output) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise(resolve => setTimeout(resolve, 5));
        inFlight -= 1;
        await fs.writeFile(output, stl);
        return "";
      },
    });
    expect(peak).toBe(1);
  });

  test("a failure reports the lowest failing part and does not start later parts", async () => {
    const started: string[] = [];
    await expect(renderAssemblyParts({
      scadSource: "cube(1);", parts, maxConcurrency: 3,
      render: async (_source, output, definitions) => {
        const selector = String(definitions?.agentscad_part);
        started.push(selector);
        await new Promise(resolve => setTimeout(resolve, selector === "a" ? 30 : 5));
        if (selector === "b" || selector === "c") throw new Error(`renderer failed for ${selector}`);
        await fs.writeFile(output, stl);
        return "";
      },
    })).rejects.toThrow("renderer failed for b");
    expect(started).toEqual(["a", "b", "c"]);
  });

  test("default concurrency honors native core cap, WASM worker pool, and ephemeral serverless ceiling", () => {
    const saved = {
      backend: process.env.AGENTSCAD_OPENSCAD_BACKEND,
      limit: process.env.AGENTSCAD_RENDER_CONCURRENCY,
      wasmLimit: process.env.AGENTSCAD_WASM_CONCURRENCY,
      vercel: process.env.VERCEL,
    };
    try {
      process.env.AGENTSCAD_OPENSCAD_BACKEND = "native";
      delete process.env.AGENTSCAD_RENDER_CONCURRENCY;
      delete process.env.AGENTSCAD_WASM_CONCURRENCY;
      delete process.env.VERCEL;
      expect(resolveMaxConcurrency(undefined, 12, false)).toBe(defaultNativeRenderConcurrency());
      expect(resolveMaxConcurrency(undefined, 2, false)).toBe(2);
      expect(resolveMaxConcurrency(undefined, 6, true)).toBe(1);
      expect(resolveMaxConcurrency(3, 6, false)).toBe(3);
      expect(resolveMaxConcurrency(0, 6, false)).toBe(1);
      expect(resolveMaxConcurrency(Number.NaN, 6, false)).toBe(1);
      process.env.AGENTSCAD_RENDER_CONCURRENCY = "6";
      expect(resolveMaxConcurrency(undefined, 6, false)).toBe(6);

      process.env.AGENTSCAD_OPENSCAD_BACKEND = "wasm";
      expect(resolveMaxConcurrency(undefined, 12, false)).toBe(resolveWasmConcurrency());
      process.env.AGENTSCAD_WASM_CONCURRENCY = "2";
      expect(resolveMaxConcurrency(undefined, 6, false)).toBe(2);
      delete process.env.AGENTSCAD_WASM_CONCURRENCY;
      process.env.VERCEL = "1";
      expect(resolveMaxConcurrency(undefined, 6, false)).toBe(1);
    } finally {
      if (saved.backend === undefined) delete process.env.AGENTSCAD_OPENSCAD_BACKEND;
      else process.env.AGENTSCAD_OPENSCAD_BACKEND = saved.backend;
      if (saved.limit === undefined) delete process.env.AGENTSCAD_RENDER_CONCURRENCY;
      else process.env.AGENTSCAD_RENDER_CONCURRENCY = saved.limit;
      if (saved.wasmLimit === undefined) delete process.env.AGENTSCAD_WASM_CONCURRENCY;
      else process.env.AGENTSCAD_WASM_CONCURRENCY = saved.wasmLimit;
      if (saved.vercel === undefined) delete process.env.VERCEL;
      else process.env.VERCEL = saved.vercel;
    }
  });
});
