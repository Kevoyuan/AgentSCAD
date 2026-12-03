import { z } from "zod";

/**
 * An assembly specification is an intent contract, not proof that the source
 * geometry satisfies it. All coordinates are millimetres in a right-handed
 * system. A transform is row-major and maps part-local coordinates to the
 * assembly frame, with translation in entries 3, 7 and 11.
 */
const id = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/);
const text = z.string().trim().min(1).max(500);
const finite = z.number().finite();
const vec3 = z.tuple([finite, finite, finite]);
const axis = vec3.refine((v) => Math.hypot(...v) > 1e-9, "Axis direction must be nonzero");
const transform = z.tuple([
  finite, finite, finite, finite,
  finite, finite, finite, finite,
  finite, finite, finite, finite,
  finite, finite, finite, finite,
]).superRefine((m, ctx) => {
  const eps = 1e-6;
  const err = (message: string) => ctx.addIssue({ code: "custom", message });
  if (Math.abs(m[12]) > eps || Math.abs(m[13]) > eps || Math.abs(m[14]) > eps || Math.abs(m[15] - 1) > eps) {
    err("Transform must have homogeneous last row [0, 0, 0, 1]");
  }
  const columns = [[m[0], m[4], m[8]], [m[1], m[5], m[9]], [m[2], m[6], m[10]]];
  for (let i = 0; i < 3; i++) {
    for (let j = i; j < 3; j++) {
      const dot = columns[i].reduce((sum, n, k) => sum + n * columns[j][k], 0);
      if (Math.abs(dot - (i === j ? 1 : 0)) > eps) err("Transform rotation must be orthonormal");
    }
  }
  const det = m[0] * (m[5] * m[10] - m[6] * m[9]) - m[1] * (m[4] * m[10] - m[6] * m[8]) + m[2] * (m[4] * m[9] - m[5] * m[8]);
  if (Math.abs(det - 1) > eps) err("Transform must preserve handedness");
});
export function validateRigidTransform(input: unknown) {
  return transform.safeParse(input);
}

const range = z.object({ min: finite, max: finite, unit: z.enum(["mm", "deg"]) }).strict()
  .refine((r) => r.min <= r.max, "Range min must not exceed max");
const frame = z.object({ origin: vec3, direction: axis }).strict();

const part = z.object({
  id, name: text,
  /** Export selector is an identifier, never executable SCAD or a path. */
  selector: id,
  source: z.enum(["generated", "purchased"]),
  material: text.nullable(),
}).strict();
const instance = z.object({ id, partId: id, subassemblyId: id.nullable(), transform }).strict();
const toolApproach = z.object({
  id,
  instanceId: id,
  /** World direction from outside the target toward its centre. */
  direction: axis,
}).strict();
const toolAccess = z.object({
  toolRadiusMm: finite.positive().max(100),
  toolLengthMm: finite.positive().max(1000),
  segments: z.number().int().min(8).max(64).optional(),
  /** Distance from the target-face extreme to the tool tip at the first sample. */
  fromMm: finite.nonnegative(),
  /** Declared final tip offset from the target-face extreme. */
  contactMm: finite.nonnegative(),
  contactToleranceMm: finite.nonnegative().max(5).optional(),
  samples: z.number().int().min(4).max(64).optional(),
  approaches: z.array(toolApproach).min(1).max(8),
}).strict().superRefine((value, ctx) => {
  if (!(value.fromMm > value.contactMm)) {
    ctx.addIssue({ code: "custom", path: ["fromMm"], message: "Tool start distance must exceed the final contact distance" });
  }
  if (new Set(value.approaches.map(item => item.id)).size !== value.approaches.length) {
    ctx.addIssue({ code: "custom", path: ["approaches"], message: "Tool approach IDs must be unique" });
  }
});
/** Rendering subset only. Passing it never validates connections or operations. */
export const AssemblyDiagnosticLayoutSchema = z.object({
  schemaVersion:z.literal(1),units:z.literal("mm"),coordinateSystem:z.literal("right-handed"),
  parts:z.array(part).min(1).max(8),instances:z.array(instance).min(2).max(8),
}).strip().superRefine((layout,ctx)=>{
  const error=(message:string)=>ctx.addIssue({code:"custom",message});
  for(const [label,values] of [["part",layout.parts.map(p=>p.id)],["selector",layout.parts.map(p=>p.selector)],["instance",layout.instances.map(i=>i.id)]] as const)
    if(new Set(values).size!==values.length)error(`Duplicate diagnostic ${label}`);
  const ids=new Set(layout.parts.map(p=>p.id));
  if(layout.instances.some(i=>!ids.has(i.partId)))error("Unknown diagnostic part reference");
});
export type AssemblyDiagnosticLayout = z.infer<typeof AssemblyDiagnosticLayoutSchema>;
const subassembly = z.object({ id, name: text, parentId: id.nullable() }).strict();
const connection = z.object({
  id,
  type: z.enum(["fixed", "revolute", "prismatic", "screw", "gear", "other"]),
  a: id, b: id,
  /** Axes are expressed in each corresponding instance's local frame. */
  frameA: frame.nullable(), frameB: frame.nullable(),
  range: range.nullable(),
  // Unknown values are null; they must never be interpreted as zero.
  pitchMm: finite.positive().nullable(),
  ratio: finite.refine((n) => n !== 0, "Ratio must be nonzero").nullable(),
  /**
   * Which instance carries the bore. Optional so existing declarations keep
   * their exact hash; without it a fit measurement must be told the role.
   */
  boreInstanceId: id.optional(),
  /**
   * Explicit lateral tolerance for independently binding the bore axis to one
   * circular void contour. Omission keeps intended-feature identity NOT_RUN.
   */
  boreIdentityToleranceMm: finite.positive().max(5).optional(),
  /**
   * Maximum spacing for axial centre samples between measured stations.
   * Omission keeps continuity between stations NOT_RUN.
   */
  boreContinuityMaxGapMm: finite.positive().max(5).optional(),
  /**
   * Optional angular samples on two interior-radius rings at each axial probe.
   * Zero or omission keeps centre-line-only sampling.
   */
  boreContinuityRadialSamples: z.number().int().min(0).max(64).optional(),
  /**
   * Fraction of the measured inscribed radius to certify as a continuously
   * empty cylindrical channel between measured stations.
   */
  boreContinuousClearanceRadiusFactor: finite.min(0.1).max(0.98).optional(),
  /** Signed millimetre offsets along frameA's axis, not world Z or frameB.
   * Proposed measurement scope, never proof of the whole mating surface. */
  fitStationsMm: z.array(finite).min(2).max(16)
    .refine(values => values.every((value, index) => index === 0 || value > values[index - 1]),
      "Fit stations must be strictly increasing").optional(),
  allowedContact: z.array(text).max(100),
}).strict();
const gearMarkerBand = z.object({
  minRadiusMm: finite.positive().max(1000),
  maxRadiusMm: finite.positive().max(1000),
}).strict().refine(band => band.maxRadiusMm > band.minRadiusMm, "Marker band needs a positive width");
const motion = z.object({
  id, inputConnectionId: id, range,
  /** Proposed source binding. Zero degrees denotes the declared assembly pose.
   * The verifier measures the source outputs before accepting this claim. */
  sourceInput: z.object({
    parameter: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/)
      .refine(value => !["agentscad_part", "agentscad_pose"].includes(value), "Reserved source control"),
    poseSelectors: z.record(id, id).refine(value => Object.keys(value).length <= 8, "Too many pose selectors"),
    /** Component → carrier instance during the sampled working motion. */
    workingPoseAttachments: z.record(id, id).refine(value => Object.keys(value).length <= 4, "Too many working-pose attachments").optional(),
    /** Radial windows for distinct orientation markers on the ring and carrier meshes. */
    planetaryMarkerBands: z.object({ ring: gearMarkerBand, carrier: gearMarkerBand }).strict().optional(),
  }).strict().optional(),
}).strict();
const manufacturing = z.object({
  process: text.nullable(), material: text.nullable(), machine: text.nullable(),
  notes: z.array(text).max(100),
}).strict();
export const RigidTrajectorySchema=z.object({
  /** Stages always describe removal starting at the assembled instance pose.
   * Insertion explicitly requests their geometric reverse. */
  traversal:z.enum(["forward","reverse"]),
  stages:z.array(z.discriminatedUnion("type",[
    z.object({type:z.literal("translate"),deltaMm:axis}).strict(),
    z.object({type:z.literal("rotate"),axis:frame,angleDeg:finite.refine(n=>Math.abs(n)>1e-9,"Rotation must be nonzero")}).strict(),
  ])).min(1).max(32),
}).strict();
export type RigidTrajectory=z.infer<typeof RigidTrajectorySchema>;
const operation = z.object({
  id, action: z.enum(["assemble", "disassemble"]), instanceId: id,
  /** Waypoints are poses in the assembly frame, not an automatic collision proof. */
  waypoints: z.array(transform).max(200), tools: z.array(text).max(30),
  /** Ideal screw motion in world coordinates, starting at the instance's declared pose.
   * An optional field preserves the exact canonical form of earlier declarations. */
  screwTrajectory: z.object({
    axis: frame, hand: z.enum(["right", "left"]), leadMm: finite.positive(),
    startAngleDeg: finite, endAngleDeg: finite,
  }).strict().optional(),
  rigidTrajectory:RigidTrajectorySchema.optional(),
}).strict().superRefine((value, ctx) => {
  if (value.screwTrajectory && value.waypoints.length !== 0)
    ctx.addIssue({ code: "custom", path: ["waypoints"], message: "Screw trajectories require an empty waypoint array" });
  if (value.screwTrajectory && value.screwTrajectory.startAngleDeg === value.screwTrajectory.endAngleDeg)
    ctx.addIssue({ code: "custom", path: ["screwTrajectory"], message: "Screw trajectory must have nonzero travel" });
  if(value.rigidTrajectory){
    if(value.waypoints.length||value.screwTrajectory)ctx.addIssue({code:"custom",path:["rigidTrajectory"],message:"Rigid trajectories require empty waypoints and no screw trajectory"});
    if(value.rigidTrajectory.traversal!==(value.action==="disassemble"?"forward":"reverse"))ctx.addIssue({code:"custom",path:["rigidTrajectory","traversal"],message:"Removal uses forward stages from the assembled pose; insertion explicitly uses reverse"});
  }
});

const translationProbe = z.object({
  id, instanceId: id, startTransform: transform,
  translationMm: axis, samples: z.number().int().min(2).max(65),
  expected: z.enum(["blocked", "clear"]),
}).strict();

export const AssemblySpecSchema = z.object({
  schemaVersion: z.literal(1),
  units: z.literal("mm"),
  coordinateSystem: z.literal("right-handed"),
  parts: z.array(part).min(1).max(200),
  instances: z.array(instance).min(1).max(500),
  subassemblies: z.array(subassembly).max(200),
  connections: z.array(connection).max(1000),
  groundedInstanceId: id.nullable(),
  motions: z.array(motion).max(100),
  operations: z.array(operation).max(1000),
  /** Optional declared geometric experiments, never load or physical qualification. */
  translationProbes: z.array(translationProbe).max(64).optional(),
  /** Optional sampled cylindrical-tool reachability declaration. */
  toolAccess: toolAccess.optional(),
  manufacturing: manufacturing.nullable(),
  assumptions: z.array(text).max(100),
  unknowns: z.array(text).max(100),
}).strict().superRefine((spec, ctx) => {
  const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: "custom", path, message });
  const checkUnique = (items: {id: string}[], path: string) => {
    const seen = new Set<string>();
    items.forEach((item, i) => {
      if (seen.has(item.id)) issue([path, i, "id"], `Duplicate ${path} ID: ${item.id}`);
      seen.add(item.id);
    });
    return seen;
  };
  const parts = checkUnique(spec.parts, "parts");
  const instances = checkUnique(spec.instances, "instances");
  const groups = checkUnique(spec.subassemblies, "subassemblies");
  const connections = checkUnique(spec.connections, "connections");
  checkUnique(spec.motions, "motions");
  checkUnique(spec.operations, "operations");
  checkUnique(spec.translationProbes ?? [], "translationProbes");
  const selectors = new Set<string>();
  spec.parts.forEach((p, i) => {
    if (selectors.has(p.selector)) issue(["parts", i, "selector"], `Duplicate selector: ${p.selector}`);
    selectors.add(p.selector);
  });
  spec.instances.forEach((v, i) => {
    if (!parts.has(v.partId)) issue(["instances", i, "partId"], "Unknown part ID");
    if (v.subassemblyId !== null && !groups.has(v.subassemblyId)) issue(["instances", i, "subassemblyId"], "Unknown subassembly ID");
  });
  const parent = new Map(spec.subassemblies.map((g) => [g.id, g.parentId]));
  spec.subassemblies.forEach((g, i) => {
    if (g.parentId !== null && !groups.has(g.parentId)) issue(["subassemblies", i, "parentId"], "Unknown parent subassembly ID");
    const visited = new Set<string>();
    let current: string | null | undefined = g.id;
    while (current != null) {
      if (visited.has(current)) { issue(["subassemblies", i, "parentId"], "Subassembly hierarchy contains a cycle"); break; }
      visited.add(current); current = parent.get(current);
    }
  });
  if (spec.groundedInstanceId !== null && !instances.has(spec.groundedInstanceId)) issue(["groundedInstanceId"], "Unknown grounded instance");
  spec.connections.forEach((c, i) => {
    if (!instances.has(c.a)) issue(["connections", i, "a"], "Unknown instance ID");
    if (!instances.has(c.b)) issue(["connections", i, "b"], "Unknown instance ID");
    if (c.a === c.b) issue(["connections", i], "A connection requires two distinct instances");
    if (c.boreInstanceId !== undefined && c.boreInstanceId !== c.a && c.boreInstanceId !== c.b) {
      issue(["connections", i, "boreInstanceId"], "Bore instance must be one of the connection's instances");
    }
    if (c.boreIdentityToleranceMm !== undefined && c.boreInstanceId === undefined) {
      issue(["connections", i, "boreIdentityToleranceMm"], "A bore identity tolerance requires boreInstanceId");
    }
    if (c.boreContinuityMaxGapMm !== undefined && c.boreInstanceId === undefined) {
      issue(["connections", i, "boreContinuityMaxGapMm"], "A bore continuity gap requires boreInstanceId");
    }
    if (c.boreContinuityRadialSamples !== undefined &&
        (c.boreInstanceId === undefined || c.boreContinuityMaxGapMm === undefined)) {
      issue(["connections", i, "boreContinuityRadialSamples"], "Bore radial continuity samples require boreInstanceId and boreContinuityMaxGapMm");
    }
    if (c.boreContinuousClearanceRadiusFactor !== undefined && c.boreInstanceId === undefined) {
      issue(["connections", i, "boreContinuousClearanceRadiusFactor"], "A continuous bore clearance certificate requires boreInstanceId");
    }
  });
  spec.motions.forEach((m, i) => {
    if (!connections.has(m.inputConnectionId)) issue(["motions", i, "inputConnectionId"], "Unknown input connection ID");
    if (m.sourceInput) {
      const attachments = m.sourceInput.workingPoseAttachments ?? {};
      for (const [child, carrier] of Object.entries(attachments)) {
        if (!instances.has(child) || !instances.has(carrier) || child === spec.groundedInstanceId ||
            child === carrier || Object.hasOwn(attachments, carrier))
          issue(["motions", i, "sourceInput", "workingPoseAttachments", child],
            "An attachment needs distinct declared instances and a non-attached carrier");
      }
      const selectors = m.sourceInput.poseSelectors;
      const expectedInstances = [...instances].sort();
      const actualInstances = Object.keys(selectors).sort();
      const missingInstances = expectedInstances.filter((id) => !actualInstances.includes(id));
      const unknownInstances = actualInstances.filter((id) => !expectedInstances.includes(id));
      if (missingInstances.length || unknownInstances.length) {
        const details = [
          missingInstances.length ? `Missing: ${missingInstances.join(", ")}.` : "",
          unknownInstances.length ? `Unknown: ${unknownInstances.join(", ")}.` : "",
        ].filter(Boolean).join(" ");
        issue(["motions", i, "sourceInput", "poseSelectors"], `Every instance needs a pose selector. ${details}`.trim());
      }
      if (new Set(Object.values(selectors)).size !== Object.values(selectors).length || Object.values(selectors).includes("all"))
        issue(["motions", i, "sourceInput", "poseSelectors"], "Pose selectors must be distinct and cannot select all");
    }
  });
  spec.operations.forEach((o, i) => {
    if (!instances.has(o.instanceId)) issue(["operations", i, "instanceId"], "Unknown instance ID");
  });
  spec.translationProbes?.forEach((probe, i) => {
    if (!instances.has(probe.instanceId)) issue(["translationProbes", i, "instanceId"], "Unknown instance ID");
    if (probe.instanceId === spec.groundedInstanceId) issue(["translationProbes", i, "instanceId"], "Cannot probe the grounded instance as moving");
  });
  spec.toolAccess?.approaches.forEach((approach, i) => {
    if (!instances.has(approach.instanceId)) issue(["toolAccess", "approaches", i, "instanceId"], "Unknown instance ID");
  });
});

export type AssemblySpec = z.infer<typeof AssemblySpecSchema>;
export function validateAssemblySpec(input: unknown) {
  return AssemblySpecSchema.safeParse(input);
}
