import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { buildAssemblyBundle } from "./assembly-bundle";
import { AssemblyBundleVerificationError, readVerifiedAssemblyBundle, verifyAssemblyBundle } from "./verify-assembly-bundle";
import { boxStl } from "../geometry/__tests__/solids";
import { canonicalJson, sha256Hex } from "../canonical-json";
import { deriveRequirementContract } from "../requirements/extract-requirements";
import { extractEmbeddedAssemblySpec } from "./embedded-spec";
import { bindExternalGearPair, GEAR_PAIR_CHECKER_VERSION } from "./gear-pair-binding";
import { gearMeshPath, type GearEvidenceData } from "./gear-evidence";
import { measureExternalGearPose, summarizeExternalGearPair } from "./gear-pair-measurement";
import { rerenderVerifiedGearEvidence } from "./rerender-gear-evidence";

const pose = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function specification(purchased = false) {
  const parts = [
    { id: "base", name: "Base", selector: "base", source: "generated", material: null },
    { id: "lid", name: "Lid", selector: "lid", source: purchased ? "purchased" : "generated", material: null },
  ];
  return {
    schemaVersion: 1, units: "mm", coordinateSystem: "right-handed",
    parts, instances: [
      { id: "base1", partId: "base", subassemblyId: null, transform: pose },
      { id: "lid1", partId: "lid", subassemblyId: null, transform: pose },
      { id: "lid2", partId: "lid", subassemblyId: null, transform: pose },
    ],
    subassemblies: [], connections: [], groundedInstanceId: "base1",
    motions: [], operations: [], manufacturing: null, assumptions: [], unknowns: [],
  };
}

const meshes = {
  base: boxStl([0, 0, 0], [10, 10, 2]),
  lid: boxStl([0, 0, 4], [7, 7, 6]),
};

async function bundle(purchased = false) {
  return buildAssemblyBundle({
    scadSource: "cube(1);", spec: specification(purchased),
    render: async () => ({
      parts: Object.entries(meshes).filter(([id]) => !purchased || id !== "lid").map(([partId, stl]) => ({
        partId, stl, sha256: createHash("sha256").update(stl).digest("hex"),
        triangleCount: stl.readUInt32LE(80), diagnostics: "",
      })),
      purchasedPartIds: purchased ? ["lid"] : [],
    }),
  });
}

function edit(zip: Uint8Array, change: (files: Record<string, Uint8Array>) => void): Uint8Array {
  const files = unzipSync(zip);
  change(files);
  return zipSync(files);
}

function mutateManifest(files: Record<string, Uint8Array>, mutate: (manifest: Record<string, any>) => void) {
  const manifest = JSON.parse(strFromU8(files["manifest.json"]));
  mutate(manifest);
  files["manifest.json"] = strToU8(JSON.stringify(manifest));
}

function expectFailure(bytes: Uint8Array, code: string, options?: Parameters<typeof verifyAssemblyBundle>[1]) {
  try {
    verifyAssemblyBundle(bytes, options);
    throw new Error("Expected bundle verification to fail");
  } catch (error) {
    expect(error).toBeInstanceOf(AssemblyBundleVerificationError);
    expect((error as AssemblyBundleVerificationError).code).toBe(code);
  }
}

describe("independent assembly export verification", () => {
  test("checks saved gear report bindings and the exact posed mesh bytes independently", async () => {
    const scadSource = await Bun.file("benchmarks/assembly/gear_pair.scad").text();
    const declaration = extractEmbeddedAssemblySpec(scadSource);
    if (declaration.status !== "valid") throw new Error("Missing gear declaration");
    const spec = declaration.spec;
    const binding = bindExternalGearPair(spec);
    if (!binding) throw new Error("Missing gear binding");
    const request = "External gear pair";
    const contract = deriveRequirementContract({ request });
    const parts = { pinion: meshes.base, wheel: meshes.lid };
    const render = async () => ({
      parts: Object.entries(parts).map(([partId, stl]) => ({
        partId, stl, sha256: sha256Hex(stl), triangleCount: stl.readUInt32LE(80), diagnostics: "",
      })),
      purchasedPartIds: [],
    });
    const options = { scadSource, spec, render, contractSnapshot: { contract, request },
      contractGate: { evidenceCurrent: false } };
    const original = await buildAssemblyBundle(options);
    const bindingData = {
      sourceSha256: original.manifest.sourceSha256, specSha256: original.manifest.specificationSha256,
      contractSha256: original.manifest.contract.binding!.sha256, binding,
      checkerVersion: GEAR_PAIR_CHECKER_VERSION, rendererBackend: "native" as const,
    };
    const files = new Map<string, Buffer>();
    const measured = binding.anglesDeg.flatMap(inputDeg => Object.entries(parts).map(([instanceId, stl]) => {
      const mesh = { inputDeg, instanceId, stlSha256: sha256Hex(stl), triangleCount: stl.readUInt32LE(80), byteLength: stl.length };
      files.set(gearMeshPath(binding, mesh), stl);
      return mesh;
    }));
    const data: GearEvidenceData = {
      ...bindingData, schemaVersion: 1, mode: "external-gear-pair", checkedAt: "2026-01-01T00:00:00.000Z",
      requirementFingerprint: "a".repeat(64), confirmedRequirementCurrent: false,
      bindingSha256: sha256Hex(canonicalJson(bindingData)), meshes: measured, meshRetention: "COMPLETE",
      report: summarizeExternalGearPair(binding, binding.anglesDeg.map(inputDeg =>
        measureExternalGearPose(binding, inputDeg, [parts.pinion, parts.wheel]))),
    };
    const evidence = { ...data, evidenceSha256: sha256Hex(canonicalJson(data)) };
    const recorded = await buildAssemblyBundle({ ...options, gearEvidence: { evidence, files } });
    expect(verifyAssemblyBundle(recorded.zip).gearEvidence).toEqual({
      sha256: evidence.evidenceSha256, verifiedMeshCount: 10,
    });
    expect(verifyAssemblyBundle(recorded.zip, { remeasureGear: true }).gearRemeasurement).toMatchObject({
      status: "PASS", measurementStatus: "NOT_RUN", meshCount: 10,
      ratios: [{ instanceId: "wheel", status: "NOT_RUN", assemblyFrameRatio: null }],
    });
    const verifiedInputs = readVerifiedAssemblyBundle(recorded.zip);
    const renderedInputs: Array<readonly [unknown, unknown]> = [];
    const complete = await rerenderVerifiedGearEvidence(verifiedInputs, {
      render: async (source, parameters) => {
        expect(source).toBe(scadSource);
        expect(parameters?.agentscad_pose).toBe(true);
        const selector = parameters?.agentscad_part;
        renderedInputs.push([parameters?.input_deg, selector]);
        return selector === "pinion_pose" ? parts.pinion : parts.wheel;
      },
    });
    expect(complete).toMatchObject({ status: "PASS", matches: 10, differences: 0, unresolved: 0 });
    expect(renderedInputs).toEqual(binding.anglesDeg.flatMap(angle =>
      binding.parts.map(part => [angle, part.selector] as const)));
    const missingFacet = Buffer.from(parts.wheel.subarray(0, parts.wheel.length - 50));
    missingFacet.writeUInt32LE(parts.wheel.readUInt32LE(80) - 1, 80);
    const changed = await rerenderVerifiedGearEvidence(verifiedInputs, {
      render: async (_source, parameters) => parameters?.agentscad_part === "pinion_pose" ? parts.pinion
        : parameters?.input_deg === 30 ? missingFacet : parts.wheel,
    });
    expect(changed).toMatchObject({ status: "FAIL", matches: 9, differences: 1, unresolved: 0 });
    if (!("comparisons" in changed)) throw new Error("Expected pose comparisons");
    expect(changed.comparisons.find(item => item.status === "FAIL")?.archivePath)
      .toBe("gear-evidence/pose-3/wheel.stl");
    const dependentSource = "include <unarchived-library.scad>\n" + scadSource;
    const dependentBinding = { ...bindingData, sourceSha256: sha256Hex(dependentSource) };
    const dependentRecord = { ...data, ...dependentBinding, bindingSha256: sha256Hex(canonicalJson(dependentBinding)) };
    const dependent = await buildAssemblyBundle({ ...options, scadSource: dependentSource, gearEvidence: {
      evidence: { ...dependentRecord, evidenceSha256: sha256Hex(canonicalJson(dependentRecord)) }, files,
    } });
    let renderedDependent = false;
    expect(await rerenderVerifiedGearEvidence(readVerifiedAssemblyBundle(dependent.zip), {
      backend: "native", render: async () => { renderedDependent = true; return parts.wheel; },
    })).toMatchObject({ status: "NOT_RUN", unresolved: 10, reason: expect.stringContaining("unarchived-library.scad") });
    expect(renderedDependent).toBe(false);
    const firstMesh = gearMeshPath(binding, measured[0]);
    expectFailure(edit(recorded.zip, archive => { archive[firstMesh][90] ^= 1; }), "INVALID_GEAR_MESH");
    expectFailure(edit(recorded.zip, archive => { delete archive[firstMesh]; }), "INVALID_GEAR_MESH");
    expectFailure(edit(recorded.zip, archive => {
      mutateManifest(archive, manifest => {
        const { evidenceSha256: _digest, ...edited } = manifest.gearEvidence;
        edited.report.samples[0].pinion.artifactSha256 = "b".repeat(64);
        manifest.gearEvidence = { ...edited, evidenceSha256: sha256Hex(canonicalJson(edited)) };
      });
    }), "INVALID_GEAR_EVIDENCE");
    const forgedVerdict = edit(recorded.zip, archive => {
      mutateManifest(archive, manifest => {
        const { evidenceSha256: _digest, ...edited } = manifest.gearEvidence;
        edited.report.status = "PASS";
        manifest.gearEvidence = { ...edited, evidenceSha256: sha256Hex(canonicalJson(edited)) };
      });
    });
    expect(verifyAssemblyBundle(forgedVerdict).status).toBe("PASS");
    expectFailure(forgedVerdict, "GEAR_REMEASUREMENT_MISMATCH", { remeasureGear: true });

    const changeBinding = (archive: Record<string, Uint8Array>, update: (binding: Record<string, any>) => void) => {
      mutateManifest(archive, manifest => {
        const { evidenceSha256: _digest, ...edited } = manifest.gearEvidence;
        update(edited);
        const { sourceSha256, specSha256, contractSha256, binding, checkerVersion, rendererBackend } = edited;
        edited.bindingSha256 = sha256Hex(canonicalJson({ sourceSha256, specSha256, contractSha256, binding, checkerVersion, rendererBackend }));
        manifest.gearEvidence = { ...edited, evidenceSha256: sha256Hex(canonicalJson(edited)) };
      });
    };
    const forgedBinding = edit(recorded.zip, archive => changeBinding(archive, edited => { edited.binding.ratio = -0.4; }));
    expect(verifyAssemblyBundle(forgedBinding).status).toBe("PASS");
    expectFailure(forgedBinding, "GEAR_REMEASUREMENT_MISMATCH", { remeasureGear: true });
    await expect(rerenderVerifiedGearEvidence(readVerifiedAssemblyBundle(forgedBinding), {
      render: async () => { throw new Error("Forged bindings must be rejected before rendering."); },
    })).rejects.toThrow("Recomputed gear evidence differs at binding.ratio");
    const futureChecker = edit(recorded.zip, archive => changeBinding(archive, edited => {
      edited.checkerVersion = "external-gear-pair/v999";
    }));
    expect(verifyAssemblyBundle(futureChecker, { remeasureGear: true }).gearRemeasurement?.status).toBe("NOT_RUN");
    const omitted: GearEvidenceData = { ...data, meshRetention: "OMITTED_LIMIT",
      meshes: data.meshes.map(mesh => ({ ...mesh, triangleCount: 20_000, byteLength: 1_000_084 })) };
    const omittedBundle = await buildAssemblyBundle({ ...options, gearEvidence: {
      evidence: { ...omitted, evidenceSha256: sha256Hex(canonicalJson(omitted)) }, files: null,
    } });
    const omittedResult = verifyAssemblyBundle(omittedBundle.zip, { remeasureGear: true });
    expect(omittedResult.gearEvidence?.verifiedMeshCount).toBe(0);
    expect(omittedResult.gearRemeasurement).toEqual({
      status: "NOT_RUN", reason: "The measured STL bytes exceeded the retention limit.",
    });
    expect(await rerenderVerifiedGearEvidence(readVerifiedAssemblyBundle(omittedBundle.zip))).toEqual({
      status: "NOT_RUN", reason: "The measured STL bytes exceeded the retention limit.",
    });
    const revised = await buildAssemblyBundle({ ...options, scadSource: scadSource + "\n// revised", gearEvidence: { evidence, files } });
    expect(verifyAssemblyBundle(revised.zip).gearEvidence).toBeUndefined();
    expect(verifyAssemblyBundle(revised.zip, { remeasureGear: true }).gearRemeasurement?.status).toBe("NOT_RUN");
  });
  test("checks actual ZIP bytes, canonical declaration, quantities and every STL", async () => {
    const original = await bundle();
    const result = verifyAssemblyBundle(original.zip);
    expect(result.status).toBe("PASS");
    expect(result.archiveSha256).toBe(original.sha256);
    expect(result.specificationSha256).toBe(original.manifest.specificationSha256);
    expect(result.bundleSchemaVersion).toBe(2);
    expect(result.sourceVerified).toBe(true);
    expect(result.partCount).toBe(2);
    expect(result.instanceCount).toBe(3);
    expect(result.parts.find(part => part.id === "lid")?.quantity).toBe(2);
    expect(result.contractCurrent).toBeNull();
    expect(result.limitations.join(" ")).toContain("not establish fit");
    expect(result.limitations.join(" ")).not.toContain("Source SCAD is absent");
  });

  test("independently verifies archived source and preserves legacy v1 readability", async () => {
    const original = await bundle();
    expectFailure(edit(original.zip, files => {
      files["model.scad"] = strToU8("cube(2);");
    }), "HASH_MISMATCH");
    expectFailure(edit(original.zip, files => {
      delete files["model.scad"];
    }), "MISSING_ENTRY");

    const legacy = edit(original.zip, files => {
      delete files["model.scad"];
      mutateManifest(files, manifest => {
        manifest.bundleSchemaVersion = 1;
      });
    });
    const result = verifyAssemblyBundle(legacy);
    expect(result.bundleSchemaVersion).toBe(1);
    expect(result.sourceVerified).toBe(false);
    expect(result.limitations.join(" ")).toContain("Legacy schema v1 has no model.scad");
  });

  test("checks UTF-8 independently of the source digest", async () => {
    const original = await bundle();
    const withSource = (bytes: Uint8Array) => edit(original.zip, files => {
      files["model.scad"] = bytes;
      mutateManifest(files, manifest => {
        manifest.sourceSha256 = createHash("sha256").update(bytes).digest("hex");
      });
    });
    for (const invalid of [[0xff], [0xe2, 0x82], [0xed, 0xa0, 0x80]]) {
      expectFailure(withSource(Uint8Array.from(invalid)), "INVALID_SOURCE_ENCODING");
    }
    expect(verifyAssemblyBundle(withSource(strToU8("// 齿轮 ⚙️"))).sourceVerified).toBe(true);
  });

  test("supports purchased parts without inventing a purchased STL", async () => {
    const original = await bundle(true);
    const result = verifyAssemblyBundle(original.zip);
    expect(result.parts).toEqual([
      { id: "base", source: "generated", quantity: 1, triangleCount: 12 },
      { id: "lid", source: "purchased", quantity: 2, triangleCount: null },
    ]);
  });

  test("rejects a modified STL, even when the ZIP format remains valid", async () => {
    const original = await bundle();
    const altered = edit(original.zip, files => {
      files["base.stl"] = files["base.stl"].slice();
      files["base.stl"][100] ^= 1;
    });
    expectFailure(altered, "HASH_MISMATCH");
  });

  test("rejects an altered specification, even when it is valid JSON", async () => {
    const original = await bundle();
    const altered = edit(original.zip, files => {
      const declaration = JSON.parse(strFromU8(files["specification.json"]));
      declaration.parts[0].name = "Different";
      files["specification.json"] = strToU8(JSON.stringify(declaration));
    });
    expectFailure(altered, "HASH_MISMATCH");
  });

  test("rejects invalid geometry even when an attacker updates its manifest hash", async () => {
    const original = await bundle();
    const altered = edit(original.zip, files => {
      files["base.stl"] = files["base.stl"].subarray(0, files["base.stl"].length - 50);
      mutateManifest(files, manifest => {
        manifest.parts[0].artifactSha256 = createHash("sha256").update(files["base.stl"]).digest("hex");
      });
    });
    expectFailure(altered, "INVALID_STL");
  });

  test("rejects a rehashed but noncanonical specification", async () => {
    const original = await bundle();
    const altered = edit(original.zip, files => {
      files["specification.json"] = strToU8(strFromU8(files["specification.json"]) + "\n");
      mutateManifest(files, manifest => {
        manifest.specificationSha256 = createHash("sha256").update(files["specification.json"]).digest("hex");
      });
    });
    expectFailure(altered, "NONCANONICAL_SPECIFICATION");
  });

  test("rejects manifest part quantity drift and mismatched instance transforms", async () => {
    const original = await bundle();
    expectFailure(edit(original.zip, files => mutateManifest(files, manifest => {
      manifest.parts[1].quantity = 1;
    })), "PART_MISMATCH");
    expectFailure(edit(original.zip, files => mutateManifest(files, manifest => {
      manifest.instances[0].transform[3] = 99;
    })), "SPECIFICATION_MISMATCH");
  });

  test("rejects missing, unexpected and path-traversal entries", async () => {
    const original = await bundle();
    expectFailure(edit(original.zip, files => { delete files["lid.stl"]; }), "MISSING_ENTRY");
    expectFailure(edit(original.zip, files => { files["rogue.stl"] = files["base.stl"]; }), "UNEXPECTED_ENTRY");
    expectFailure(edit(original.zip, files => { files["../base.stl"] = files["base.stl"]; }), "UNEXPECTED_ENTRY");
  });

  test("does not allow purchased parts to claim an STL artifact", async () => {
    const original = await bundle(true);
    const altered = edit(original.zip, files => mutateManifest(files, manifest => {
      manifest.parts[1].fileName = "lid.stl";
    }));
    expectFailure(altered, "PART_MISMATCH");
  });

  test("fails closed on malformed archives", () => {
    expectFailure(strToU8("not a zip"), "INVALID_ZIP");
    expectFailure(new Uint8Array(), "ARCHIVE_SIZE");
  });
});
