import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { createAssemblyPartKeyBuilder } from "../scad-part-deps";
import { assemblyRenderCacheKey, createAssemblyRenderCache } from "../assembly-render-cache";
import { renderAssemblyParts } from "../assembly-part-renderer";
import fs from "node:fs/promises";

const dummyStl = (seed: number) => {
  const buf = Buffer.alloc(134);
  buf.writeUInt32LE(1, 80);
  buf.writeFloatLE(seed, 108);
  buf.writeFloatLE(seed, 124);
  return buf;
};

describe("scad-part-deps key builder", () => {
  test("slider_crank.scad isolates static frame and transitive motion deps", async () => {
    const source = await readFile("benchmarks/assembly/slider_crank.scad", "utf8");
    const builder = createAssemblyPartKeyBuilder(source, "native|openscad");

    // Frame is completely independent of motion_angle, crank_radius, rod_length, agentscad_pose
    const frame0 = builder.keyFor({ agentscad_part: "frame", agentscad_pose: true, motion_angle: 0 });
    const frame90 = builder.keyFor({ agentscad_part: "frame", agentscad_pose: true, motion_angle: 90 });
    const frameLocal = builder.keyFor({ agentscad_part: "frame", agentscad_pose: false, motion_angle: 180 });
    const frameOtherCrank = builder.keyFor({ agentscad_part: "frame", agentscad_pose: true, motion_angle: 45, crank_radius: 12, rod_length: 40 });
    expect(frame0).not.toBeNull();
    expect(frame0).toBe(frame90);
    expect(frame0).toBe(frameLocal);
    expect(frame0).toBe(frameOtherCrank);

    // Changing $fn (source or -D) MUST invalidate frame
    const frameFnSource = createAssemblyPartKeyBuilder(source.replace("$fn = 64;", "$fn = 32;"), "native|openscad")
      .keyFor({ agentscad_part: "frame", agentscad_pose: true, motion_angle: 0 });
    expect(frameFnSource).not.toBe(frame0);

    // Editing frame_local or helper y_cylinder MUST invalidate frame
    const frameEdited = createAssemblyPartKeyBuilder(source.replace("cube([28, 4, 58])", "cube([30, 4, 58])"), "native|openscad")
      .keyFor({ agentscad_part: "frame", agentscad_pose: true, motion_angle: 0 });
    expect(frameEdited).not.toBe(frame0);

    const frameHelperEdited = createAssemblyPartKeyBuilder(source.replace("rotate([-90, 0, 0])", "rotate([90, 0, 0])"), "native|openscad")
      .keyFor({ agentscad_part: "frame", agentscad_pose: true, motion_angle: 0 });
    expect(frameHelperEdited).not.toBe(frame0);

    // Editing unrelated crank_radius assignment in source MUST NOT invalidate frame
    const frameCrankEdited = createAssemblyPartKeyBuilder(source.replace("crank_radius = 8;", "crank_radius = 9;"), "native|openscad")
      .keyFor({ agentscad_part: "frame", agentscad_pose: true, motion_angle: 0 });
    expect(frameCrankEdited).toBe(frame0);

    // Editing unrelated rod_local MUST NOT invalidate frame
    const frameRodEdited = createAssemblyPartKeyBuilder(source.replace("y_cylinder(4, 3)", "y_cylinder(5, 3)"), "native|openscad")
      .keyFor({ agentscad_part: "frame", agentscad_pose: true, motion_angle: 0 });
    expect(frameRodEdited).toBe(frame0);

    // Crank in pose mode depends on motion_angle and crank_radius, NOT rod_length
    const crank0 = builder.keyFor({ agentscad_part: "crank", agentscad_pose: true, motion_angle: 0 });
    const crank45 = builder.keyFor({ agentscad_part: "crank", agentscad_pose: true, motion_angle: 45 });
    const crankRodLen = builder.keyFor({ agentscad_part: "crank", agentscad_pose: true, motion_angle: 0, rod_length: 35 });
    const crankRadius = builder.keyFor({ agentscad_part: "crank", agentscad_pose: true, motion_angle: 0, crank_radius: 10 });
    expect(crank0).not.toBe(crank45);
    expect(crank0).toBe(crankRodLen);
    expect(crank0).not.toBe(crankRadius);

    // Crank in manufacturing mode (agentscad_pose=false) skips motion_angle via ternary pruning
    const crankLocal0 = builder.keyFor({ agentscad_part: "crank", agentscad_pose: false, motion_angle: 0 });
    const crankLocal90 = builder.keyFor({ agentscad_part: "crank", agentscad_pose: false, motion_angle: 90 });
    expect(crankLocal0).toBe(crankLocal90);

    // Slider in pose mode depends transitively on motion_angle, crank_radius, and rod_length (via pz -> cz, travel, cx)
    const slider0 = builder.keyFor({ agentscad_part: "slider", agentscad_pose: true, motion_angle: 0 });
    const slider30 = builder.keyFor({ agentscad_part: "slider", agentscad_pose: true, motion_angle: 30 });
    const sliderRadius = builder.keyFor({ agentscad_part: "slider", agentscad_pose: true, motion_angle: 0, crank_radius: 9 });
    const sliderRodLen = builder.keyFor({ agentscad_part: "slider", agentscad_pose: true, motion_angle: 0, rod_length: 30 });
    expect(slider0).not.toBe(slider30);
    expect(slider0).not.toBe(sliderRadius);
    expect(slider0).not.toBe(sliderRodLen);
  });

  test("gear_pair.scad separates pinion/wheel local and pose dependencies", async () => {
    const source = await readFile("benchmarks/assembly/gear_pair.scad", "utf8");
    const builder = createAssemblyPartKeyBuilder(source, "native|openscad");

    const pinion0 = builder.keyFor({ agentscad_part: "pinion", input_deg: 0 });
    const pinion45 = builder.keyFor({ agentscad_part: "pinion", input_deg: 45 });
    const pinionWheelTeeth = builder.keyFor({ agentscad_part: "pinion", input_deg: 0, wheel_teeth: 30 });
    const pinionThickness = builder.keyFor({ agentscad_part: "pinion", input_deg: 0, thickness: 8 });
    expect(pinion0).not.toBeNull();
    expect(pinion0).toBe(pinion45);
    expect(pinion0).toBe(pinionWheelTeeth);
    expect(pinion0).not.toBe(pinionThickness);

    const wheel0 = builder.keyFor({ agentscad_part: "wheel", input_deg: 0 });
    const wheelPinionTeeth = builder.keyFor({ agentscad_part: "wheel", input_deg: 0, pinion_teeth: 18 });
    const wheelOwnTeeth = builder.keyFor({ agentscad_part: "wheel", input_deg: 0, wheel_teeth: 30 });
    expect(wheel0).toBe(wheelPinionTeeth);
    expect(wheel0).not.toBe(wheelOwnTeeth);

    const pinionPose0 = builder.keyFor({ agentscad_part: "pinion_pose", input_deg: 0 });
    const pinionPose30 = builder.keyFor({ agentscad_part: "pinion_pose", input_deg: 30 });
    const pinionPoseWheel = builder.keyFor({ agentscad_part: "pinion_pose", input_deg: 0, wheel_teeth: 30 });
    expect(pinionPose0).not.toBe(pinionPose30);
    expect(pinionPose0).toBe(pinionPoseWheel);

    const wheelPose0 = builder.keyFor({ agentscad_part: "wheel_pose", input_deg: 0 });
    const wheelPose30 = builder.keyFor({ agentscad_part: "wheel_pose", input_deg: 30 });
    const wheelPoseRatio = builder.keyFor({ agentscad_part: "wheel_pose", input_deg: 0, ratio_sign: 1 });
    expect(wheelPose0).not.toBe(wheelPose30);
    expect(wheelPose0).not.toBe(wheelPoseRatio);
  });

  test("bails out cleanly on unsafe or non-dispatch sources", () => {
    expect(createAssemblyPartKeyBuilder("cube(1);", "r").keyFor({ agentscad_part: "a" })).toBeNull();
    expect(
      createAssemblyPartKeyBuilder('include <lib.scad>;\nagentscad_part="all";\nif (agentscad_part=="a") cube(1);', "r")
        .keyFor({ agentscad_part: "a" }),
    ).toBeNull();
    expect(
      createAssemblyPartKeyBuilder('use <lib.scad>;\nagentscad_part="all";\nif (agentscad_part=="a") cube(1);', "r")
        .keyFor({ agentscad_part: "a" }),
    ).toBeNull();
    expect(
      createAssemblyPartKeyBuilder('agentscad_part="all";\nif (agentscad_part=="a") { cube(1);', "r")
        .keyFor({ agentscad_part: "a" }),
    ).toBeNull();
    expect(
      createAssemblyPartKeyBuilder('agentscad_part="all";\nlabel = agentscad_part;\nif (agentscad_part=="a") echo(label);', "r")
        .keyFor({ agentscad_part: "a" }),
    ).toBeNull();
  });

  test("always invalidates on any top-level special $-variable change", () => {
    const base = `
      agentscad_part = "all";
      $custom_res = 16;
      if (agentscad_part == "a") cube(1);
      else sphere(1);
    `;
    const changed = base.replace("$custom_res = 16;", "$custom_res = 32;");
    const k1 = assemblyRenderCacheKey({ scadSource: base, parameters: { agentscad_part: "a" }, renderer: "r" });
    const k2 = assemblyRenderCacheKey({ scadSource: changed, parameters: { agentscad_part: "a" }, renderer: "r" });
    expect(k1).not.toBe(k2);

    const commented = `${base}\n// IGNORE_SELECTOR`;
    const k3 = assemblyRenderCacheKey({ scadSource: commented, parameters: { agentscad_part: "a" }, renderer: "r" });
    expect(k1).not.toBe(k3);
  });

  test("renderAssemblyParts reuses unaffected parts across motion_angle sweeps", async () => {
    const source = await readFile("benchmarks/assembly/slider_crank.scad", "utf8");
    const cache = createAssemblyRenderCache();
    const calls: string[] = [];
    const render = async (_src: string, out: string, defs?: Record<string, unknown>) => {
      const part = String(defs?.agentscad_part);
      calls.push(`${part}@${defs?.motion_angle}`);
      await fs.writeFile(out, dummyStl(calls.length));
      return "";
    };
    const parts = [
      { partId: "frame", selector: "frame" },
      { partId: "crank", selector: "crank" },
      { partId: "rod", selector: "rod" },
      { partId: "slider", selector: "slider" },
    ];
    await renderAssemblyParts({ scadSource: source, parts, parameters: { agentscad_pose: true, motion_angle: 0 }, render, cache });
    await renderAssemblyParts({ scadSource: source, parts, parameters: { agentscad_pose: true, motion_angle: 45 }, render, cache });
    await renderAssemblyParts({ scadSource: source, parts, parameters: { agentscad_pose: true, motion_angle: 90 }, render, cache });

    // frame rendered ONCE; crank, rod, slider rendered 3 times each = 10 total instead of 12.
    expect(calls.filter((c) => c.startsWith("frame@"))).toEqual(["frame@0"]);
    expect(calls.filter((c) => c.startsWith("crank@"))).toHaveLength(3);
    expect(calls.filter((c) => c.startsWith("rod@"))).toHaveLength(3);
    expect(calls.filter((c) => c.startsWith("slider@"))).toHaveLength(3);
  });
});
