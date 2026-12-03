import type { AssemblySpec } from "./assembly-spec";
import { transformPoint } from "../geometry/mesh-collision";

export const GEAR_PAIR_CHECKER_VERSION = "external-gear-pair/v1" as const;
export const GEAR_AXIS_ALIGNMENT = Math.cos(0.5 * Math.PI / 180);
export function bindExternalGearPair(spec: AssemblySpec) {
  if (spec.parts.length !== 2 || spec.instances.length !== 2 || spec.connections.length !== 1 ||
      spec.parts.some(part => part.source !== "generated") || spec.motions.length !== 1) return null;
  const [connection] = spec.connections;
  const [motion] = spec.motions;
  const sourceInput = motion.sourceInput;
  if (connection.type !== "gear" || connection.ratio === null || connection.ratio >= 0 ||
      motion.inputConnectionId !== connection.id || !sourceInput || sourceInput.workingPoseAttachments ||
      motion.range.unit !== "deg" || motion.range.min >= 0 || motion.range.max <= 0) return null;
  const pinion = spec.instances.find(instance => instance.id === connection.a);
  const wheel = spec.instances.find(instance => instance.id === connection.b);
  if (!pinion || !wheel || pinion.partId === wheel.partId || !connection.frameA || !connection.frameB) return null;
  const parts = [pinion, wheel].map((instance, index) => {
    const frame = index === 0 ? connection.frameA! : connection.frameB!;
    const matrix = instance.transform;
    const [x, y, z] = frame.direction;
    const alignment = (matrix[8] * x + matrix[9] * y + matrix[10] * z) / Math.hypot(x, y, z);
    const [cx, cy] = transformPoint(matrix, frame.origin);
    return { partId: instance.id, selector: sourceInput.poseSelectors[instance.id], center: [cx, cy] as [number, number], alignment };
  });
  if (parts.some(part => part.alignment < GEAR_AXIS_ALIGNMENT || !part.selector)) return null;
  // Adjacent commands stay below 90° in both the declared input and output.
  const extent = Math.min(60, -motion.range.min, motion.range.max, 178 / Math.abs(connection.ratio));
  if (extent < 2) return null;
  return {
    connectionId: connection.id, sourceParameter: sourceInput.parameter, ratio: connection.ratio,
    parts, anglesDeg: [-extent, -extent / 2, 0, extent / 2, extent],
  };
}

