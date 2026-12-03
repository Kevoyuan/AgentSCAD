import { expect, test } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFile } from "node:fs/promises";
import { I18nContext } from "@/components/i18n-provider";
import { createTranslator } from "@/lib/i18n";
import { validateAssemblySpec } from "@/lib/assembly/assembly-spec";
import { extractEmbeddedAssemblySpec } from "@/lib/assembly/embedded-spec";
import { fetchSliderCrankSourcePoseCheck, fetchSourcePoseCheck, SourcePoseCheck } from "./SourcePoseCheck";
import { SOURCE_POSE_CHECKER_VERSION } from "@/lib/assembly/source-pose-version";
import { bindExternalGearPair } from "@/lib/assembly/gear-pair-binding";
import { bindFixedRingPlanetary } from "@/lib/assembly/planetary-gear-binding";

const sha = "a".repeat(64);
const specSha = "b".repeat(64);
const query = { jobId: "test-job", sourceSha256: sha, specSha256: specSha,
  connectionId: "hinge", sourceParameter: "hinge_angle", rotationDeg: 15 };

test("planetary entry requires an unambiguous fixed ring, orbit and explicit index marker bands", async () => {
  const embedded = extractEmbeddedAssemblySpec(await readFile("benchmarks/assembly/planetary_gear.scad", "utf8"));
  if (embedded.status !== "valid") throw new Error("Planetary fixture invalid");
  const { spec } = embedded;
  expect(bindFixedRingPlanetary(spec)?.anglesDeg).toEqual([-60, -30, 0, 30, 60]);
  expect(bindFixedRingPlanetary({ ...spec, groundedInstanceId: "carrier" })).toBeNull();
  const ambiguous = structuredClone(spec);
  delete ambiguous.motions[0].sourceInput!.planetaryMarkerBands;
  expect(bindFixedRingPlanetary(ambiguous)).toBeNull();
  const html = renderToStaticMarkup(
    <I18nContext.Provider value={{ locale: "en", setLocale() {}, t: createTranslator("en") }}>
      <SourcePoseCheck jobId={query.jobId} sourceSha256={sha} specSha256={specSha} spec={spec} />
    </I18nContext.Provider>,
  );
  expect(html).toContain("Fixed-ring planetary inspection");
  expect(html).toContain("Run planetary check");
  expect(html).toContain('disabled=""');
});

test("three planet instances may share one design but must declare distinct orbit centres", async () => {
  const embedded = extractEmbeddedAssemblySpec(await readFile("benchmarks/assembly/planetary_3x.scad", "utf8"));
  if (embedded.status !== "valid") throw new Error("Three-planet fixture invalid");
  const { spec } = embedded;
  expect(spec.parts).toHaveLength(4);
  expect(bindFixedRingPlanetary(spec)?.planets.map(planet => planet.partId)).toEqual(["planet0", "planet1", "planet2"]);
  const duplicate = structuredClone(spec);
  duplicate.instances[5].transform = duplicate.instances[4].transform;
  duplicate.connections.find(joint => joint.id === "planet_bearing_2")!.frameA!.origin =
    duplicate.connections.find(joint => joint.id === "planet_bearing_1")!.frameA!.origin;
  expect(bindFixedRingPlanetary(duplicate)).toBeNull();
});

test("external gears expose an explicit check only for the supported declaration", async () => {
  const embedded = extractEmbeddedAssemblySpec(await readFile("benchmarks/assembly/gear_pair.scad", "utf8"));
  if (embedded.status !== "valid") throw new Error("Gear fixture invalid");
  const { spec } = embedded;
  expect(bindExternalGearPair(spec)?.anglesDeg).toEqual([-60, -30, 0, 30, 60]);

  const unsupported = structuredClone(spec);
  unsupported.connections[0].ratio = 0.5;
  expect(bindExternalGearPair(unsupported)).toBeNull();

  const html = renderToStaticMarkup(
    <I18nContext.Provider value={{ locale: "en", setLocale() {}, t: createTranslator("en") }}>
      <SourcePoseCheck jobId={query.jobId} sourceSha256={sha} specSha256={specSha} spec={spec} />
    </I18nContext.Provider>,
  );
  expect(html).toContain("External gear-pair inspection");
  expect(html).toContain("input_deg");
  expect(html).toContain("Run gear-pair check");
  expect(html).toContain("Load gear evidence history");
  expect(html).toContain('disabled=""');
});

test("source-pose inspection controls are explicit and never render/request on page load", async () => {
  const parsed = validateAssemblySpec(JSON.parse(await readFile("scripts/eval/assembly-fixtures/axial-hinge.spec.json", "utf8")));
  if (!parsed.success) throw new Error("Hinge fixture invalid");
  const html = renderToStaticMarkup(
    <I18nContext.Provider value={{ locale: "en", setLocale() {}, t: createTranslator("en") }}>
      <SourcePoseCheck jobId={query.jobId} sourceSha256={query.sourceSha256} specSha256={query.specSha256} spec={parsed.data} />
    </I18nContext.Provider>,
  );
  expect(html).toContain("Independent source-pose inspection");
  expect(html).toContain("hinge: fixed-instance / moving-instance");
  expect(html).toContain("type=\"checkbox\"");
  expect(html).toContain("disabled=\"\"");
  expect(html).toContain("Run source-pose comparisons");
  expect(html).not.toContain("Raw sampled surface comparison");
});

test("the explicit POST sends only source binding, never client-computed world matrices", async () => {
  let requests = 0;
  const result = await fetchSourcePoseCheck(query, async (url, init) => {
    requests++;
    expect(String(url)).toBe("/api/jobs/test-job/assembly/source-poses");
    expect(init?.method).toBe("POST");
    expect(init?.credentials).toBe("include");
    expect(init?.cache).toBe("no-store");
    const payload = JSON.parse(String(init?.body));
    expect(Object.keys(payload).sort()).toEqual([
      "confirmedBinding", "connectionId", "rotationDeg", "sourceParameter", "sourceSha256", "specSha256",
    ]);
    expect(payload.confirmedBinding).toBe(true);
    expect(payload.rotationDeg).toBe(15);
    return Response.json({
      schemaVersion: 1, checkerVersion: SOURCE_POSE_CHECKER_VERSION, rendererBackend: "native", sourceSha256: sha, specSha256: specSha,
      binding: { connectionId: "hinge", sourceParameter: "hinge_angle",
        rotationDeg: 15, independentParameterSemanticsVerified: false },
      report: { status: "PASS", sourceSha256: sha, samples: [{ id: "negative" }, { id: "zero" }, { id: "positive" }] },
      productMotionApproval: "NOT_RUN", physicalFunctionApproval: "NOT_RUN",
    });
  });
  expect(requests).toBe(1);
  expect(result.error).toBeUndefined();
  expect(result.data?.report.samples).toHaveLength(3);
});

test("seven source frames require a matching seven-frame response and do not accept forged physical clearance", async () => {
  const q = { ...query, sampleCount: 7 as const };
  const result = await fetchSourcePoseCheck(q, async (_url, init) => {
    const sent = JSON.parse(String(init?.body));
    expect(sent.sampleCount).toBe(7);
    return Response.json({
      schemaVersion:1, checkerVersion:SOURCE_POSE_CHECKER_VERSION, rendererBackend:"native", sourceSha256:sha, specSha256:specSha,
      report: {
        sourceSha256:sha, status:"PASS",
        samples:Array.from({length:7},(_,i)=>({id:"pose"+i,status:"PASS"})),
        analyticRigidSweep:{status:"NOT_RUN",unresolvedIntervals:[{fromDeg:0,toDeg:2,reason:"Near miss"}]},
      },
      binding: {connectionId:"hinge",sourceParameter:"hinge_angle",
        rotationDeg:15,sampleCount:7,independentParameterSemanticsVerified:false},
      productMotionApproval:"NOT_RUN",physicalFunctionApproval:"NOT_RUN",
    });
  });
  expect(result.error).toBeUndefined();
  expect(result.data?.report.samples).toHaveLength(7);
  const short = await fetchSourcePoseCheck(q, async()=>Response.json({
    ...result.data,report:{...result.data?.report,samples:[{id:"fake"}]},
  }));
  expect(short.error).toContain("not bound");
});

test("stale, forged and unapproved source-pose responses cannot masquerade as current data", async () => {
  const invalid = {
    schemaVersion: 1, sourceSha256: sha, specSha256: specSha,
    report: { status: "PASS", sourceSha256: sha, samples: [{},{},{}] },
    binding: { connectionId: "hinge", sourceParameter: "hinge_angle",
      rotationDeg: 15, independentParameterSemanticsVerified: false },
    productMotionApproval: "PASS", physicalFunctionApproval: "NOT_RUN",
  };
  const fake = async () => Response.json(invalid);
  const result = await fetchSourcePoseCheck(query, fake);
  expect(result.error).toContain("not bound");
  const deadline = await fetchSourcePoseCheck(query, async () => Response.json({
    error: "The complete source-pose inspection exceeded its 180-second execution budget. No motion approval was recorded.",
  }, { status: 503, headers: { "Retry-After": "30" } }));
  expect(deadline.error).toContain("execution budget");
  expect(deadline.data).toBeUndefined();
  const stale = await fetchSourcePoseCheck(query, async () => new Response("", { status: 409 }));
  expect(stale.error).toContain("Refresh");
  const falseHash = await fetchSourcePoseCheck(query, async () => Response.json({
    ...invalid, productMotionApproval: "NOT_RUN", sourceSha256: "f".repeat(64),
  }));
  expect(falseHash.error).toContain("not bound");
});

test("a recognized slider-crank exposes only the explicit nine-pose product action", async () => {
  const source = await readFile("benchmarks/assembly/slider_crank_declared.scad", "utf8");
  const embedded = extractEmbeddedAssemblySpec(source);
  if (embedded.status !== "valid") throw new Error("Slider-crank fixture invalid");
  const html = renderToStaticMarkup(
    <I18nContext.Provider value={{ locale: "en", setLocale() {}, t: createTranslator("en") }}>
      <SourcePoseCheck jobId="slider-job" sourceSha256={sha} specSha256={specSha} spec={embedded.spec} />
    </I18nContext.Provider>,
  );
  expect(html).toContain("Nine-pose slider-crank inspection");
  expect(html).toContain("motion_angle");
  expect(html).toContain("0.0, 40.0, 80.0, 120.0, 160.0, 200.0, 240.0, 280.0, 320.0");
  expect(html).toContain("Run nine-pose slider-crank check");
  expect(html).toContain("disabled=\"\"");
  expect(html).not.toContain("Symmetric angle");
});

test("slider-crank POST sends no client transforms and requires nine bound results", async () => {
  const anglesDeg = [0, 40, 80, 120, 160, 200, 240, 280, 320];
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const response = {
    schemaVersion: 2,
    mode: "slider-crank",
    checkerVersion: SOURCE_POSE_CHECKER_VERSION,
    rendererBackend: "native",
    sourceSha256: sha,
    specSha256: specSha,
    contractSha256: "c".repeat(64),
    confirmedRequirementCurrent: false,
    bindingSha256: "d".repeat(64),
    binding: {
      connectionId: "crank_axis",
      sourceParameter: "motion_angle",
      sampleCount: 9,
      anglesDeg,
      motionRange: { min: 0, max: 360, unit: "deg" },
      roles: { frame: "frame1", crank: "crank1", rod: "rod1", slider: "slider1" },
      crankRadiusMm: 8,
      rodLengthMm: 28,
      poses: anglesDeg.map((angleDeg, index) => ({
        id: `angle-${index}`,
        angleDeg,
        status: "PASS",
        reason: "measured",
        transforms: {
          frame1: identity,
          crank1: identity,
          rod1: identity,
          slider1: identity,
        },
      })),
      userConfirmed: true,
      independentParameterSemanticsVerified: false,
    },
    report: {
      sourceSha256: sha,
      status: "PASS",
      protocolSha256: "e".repeat(64),
      method: "source-pose-correspondence/v7",
      results: anglesDeg.map((_, index) => ({ id: `angle-${index}`, status: "PASS", reason: "measured" })),
    },
    productMotionApproval: "NOT_RUN",
    physicalFunctionApproval: "NOT_RUN",
    limitations: "Discrete sampled poses only.",
  };
  const result = await fetchSliderCrankSourcePoseCheck({ jobId: "slider-job", sourceSha256: sha, specSha256: specSha },
    async (url, init) => {
      expect(String(url)).toBe("/api/jobs/slider-job/assembly/source-poses");
      expect(init?.method).toBe("POST");
      const payload = JSON.parse(String(init?.body));
      expect(payload).toEqual({
        kind: "slider-crank", sourceSha256: sha, specSha256: specSha,
        sampleCount: 9, confirmedBinding: true,
      });
      return Response.json(response);
    });
  expect(result.error).toBeUndefined();
  expect(result.data?.report.results).toHaveLength(9);
  expect(result.data?.binding.poses).toHaveLength(9);
  const short = await fetchSliderCrankSourcePoseCheck({ jobId: "slider-job", sourceSha256: sha, specSha256: specSha },
    async () => Response.json({ ...response, report: { ...response.report, results: response.report.results.slice(0, 8) } }));
  expect(short.error).toContain("nine-pose protocol");
  const interrupted = {
    ...response,
    report: { ...response.report, status: "FAIL", results: [
      response.report.results[0], { id: "execution", status: "FAIL", reason: "Part guide_front produced an empty STL" },
    ] },
    binding: { ...response.binding, poses: response.binding.poses.map((pose, index) =>
      index === 0 ? pose : { ...pose, status: "NOT_RUN", reason: "No result was recorded for this pose." }) },
  };
  const incomplete = await fetchSliderCrankSourcePoseCheck({ jobId: "slider-job", sourceSha256: sha, specSha256: specSha },
    async () => Response.json(interrupted));
  expect(incomplete.data?.report.status).toBe("FAIL");
  expect(incomplete.data?.report.results[1]?.reason).toContain("guide_front");
  expect(incomplete.data?.binding.poses.map(pose => pose.status)).toEqual(["PASS", ...Array(8).fill("NOT_RUN")]);
  const guidedInput = { jobId: "slider-job", sourceSha256: sha, specSha256: specSha,
    instanceIds: ["frame1", "crank1", "rod1", "slider1", "eccentric_key", "guide_front"] };
  const guided = { ...response, binding: { ...response.binding, poses: response.binding.poses.map(pose => ({
    ...pose, transforms: { ...pose.transforms, eccentric_key: identity, guide_front: identity },
  })) } };
  expect((await fetchSliderCrankSourcePoseCheck(guidedInput, async () => Response.json(guided))).error).toBeUndefined();
  expect((await fetchSliderCrankSourcePoseCheck(guidedInput, async () => Response.json(response))).error).toContain("nine-pose protocol");
});
