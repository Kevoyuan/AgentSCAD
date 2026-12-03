import type { AssemblySpec } from "./assembly-spec";
import { transformPoint } from "../geometry/mesh-collision";
import { GEAR_AXIS_ALIGNMENT } from "./gear-pair-binding";

export const PLANETARY_GEAR_CHECKER_VERSION = "fixed-ring-planetary/v2" as const;
type Connection = AssemblySpec["connections"][number];
type Instance = AssemblySpec["instances"][number];

function centerOf(connection: Connection, instance: Instance): [number, number] | null {
  const frame = connection.a === instance.id ? connection.frameA : connection.frameB;
  if (!frame) return null;
  const [x, y, z] = frame.direction;
  const matrix = instance.transform;
  const up = (matrix[8] * x + matrix[9] * y + matrix[10] * z) / Math.hypot(x, y, z);
  if (up < GEAR_AXIS_ALIGNMENT) return null;
  const [cx, cy] = transformPoint(matrix, frame.origin);
  return [cx, cy];
}

export function bindFixedRingPlanetary(spec: AssemblySpec) {
  const planetCount = spec.instances.length - 3;
  if (planetCount < 1 || planetCount > 3 || spec.connections.length !== 2 + 3 * planetCount ||
      spec.parts.some(part => part.source !== "generated") ||
      new Set(spec.instances.map(instance => instance.partId)).size !== spec.parts.length ||
      spec.motions.length !== 1 || spec.groundedInstanceId === null) return null;
  const [motion] = spec.motions;
  const sourceInput = motion.sourceInput;
  if (!sourceInput?.planetaryMarkerBands || sourceInput.workingPoseAttachments ||
      motion.range.unit !== "deg" || motion.range.min >= 0 || motion.range.max <= 0) return null;
  const ring = spec.groundedInstanceId;
  const input = spec.connections.find(connection => connection.id === motion.inputConnectionId);
  const otherEnd = (connection: Connection, end: string) =>
    connection.a === end ? connection.b : connection.b === end ? connection.a : null;
  if (input?.type !== "revolute") return null;
  const sun = otherEnd(input, ring);
  const output = spec.connections.find(connection =>
    connection.type === "revolute" && connection !== input && otherEnd(connection, ring));
  if (!sun || !output) return null;
  const carrier = otherEnd(output, ring);
  if (!carrier || carrier === sun) return null;
  const between = (type: Connection["type"], a: string, b: string) => spec.connections.find(connection =>
    connection.type === type && otherEnd(connection, a) === b);

  const [ringInstance, sunInstance, carrierInstance] = [ring, sun, carrier]
    .map(id => spec.instances.find(instance => instance.id === id)!);
  if (new Set([ringInstance.partId, sunInstance.partId, carrierInstance.partId]).size !== 3) return null;
  const center = centerOf(input, ringInstance);
  if (!center) return null;
  const declaresAxis = (joint: Connection, instance: Instance, expected: [number, number]) => {
    const observed = centerOf(joint, instance);
    return observed !== null && Math.hypot(observed[0] - expected[0], observed[1] - expected[1]) <= 0.01;
  };
  if (!declaresAxis(input, sunInstance, center) ||
      !declaresAxis(output, ringInstance, center) || !declaresAxis(output, carrierInstance, center)) return null;

  const buildPart = (partId: string) => ({ partId, selector: sourceInput.poseSelectors[partId] });
  const planets: Array<ReturnType<typeof buildPart> & { center: [number, number] }> = [];
  for (const instance of spec.instances.filter(instance => ![ring, sun, carrier].includes(instance.id))) {
    if ([ringInstance.partId, sunInstance.partId, carrierInstance.partId].includes(instance.partId)) return null;
    const orbit = between("revolute", carrier, instance.id);
    const externalMesh = between("gear", sun, instance.id);
    const internalMesh = between("gear", ring, instance.id);
    if (!orbit || !externalMesh || !internalMesh) return null;
    const planetCenter = centerOf(orbit, instance);
    if (!planetCenter || Math.hypot(planetCenter[0] - center[0], planetCenter[1] - center[1]) < 1 ||
        planets.some(planet => Math.hypot(planet.center[0] - planetCenter[0], planet.center[1] - planetCenter[1]) < 1) ||
        !declaresAxis(orbit, carrierInstance, planetCenter) ||
        !declaresAxis(externalMesh, sunInstance, center) || !declaresAxis(externalMesh, instance, planetCenter) ||
        !declaresAxis(internalMesh, ringInstance, center) || !declaresAxis(internalMesh, instance, planetCenter)) return null;
    planets.push({ ...buildPart(instance.id), center: planetCenter });
  }

  if (input.range && input.range.unit !== "deg") return null;
  const extent = Math.min(60, -motion.range.min, motion.range.max, ...(input.range ? [-input.range.min, input.range.max] : []));
  const parts = [buildPart(ring), buildPart(sun), buildPart(carrier), ...planets];
  if (extent < 2 || parts.some(part => !part.selector)) return null;

  return {
    connectionId: input.id,
    sourceParameter: sourceInput.parameter,
    parts,
    center,
    planets,
    ringTransform: ringInstance.transform,
    ringLocalSelector: spec.parts.find(part => part.id === ringInstance.partId)!.selector,
    markerBands: sourceInput.planetaryMarkerBands,
    anglesDeg: [-extent, -extent / 2, 0, extent / 2, extent],
  };
}
