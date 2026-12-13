import { readBinaryStl, type TriangleMesh } from "@/lib/geometry/stl-mesh";
import { StepInputError } from "./errors";

const MAX_TRIANGLES = 2_000_000;

/**
 * One facet with its three vertices. Scientific notation is accepted because
 * OpenSCAD writes ASCII STL with exponents for small coordinates.
 */
const ASCII_FACET =
  /facet\s+normal\s+(\S+)\s+(\S+)\s+(\S+)\s+outer\s+loop\s+vertex\s+(\S+)\s+(\S+)\s+(\S+)\s+vertex\s+(\S+)\s+(\S+)\s+(\S+)\s+vertex\s+(\S+)\s+(\S+)\s+(\S+)\s+endloop\s+endfacet/gi;

export function isBinaryStl(data: Buffer): boolean {
  if (data.length < 84) return false;
  const triangleCount = data.readUInt32LE(80);
  return triangleCount > 0 && 84 + 50 * triangleCount === data.length;
}

/**
 * Read binary or ASCII STL into the shared triangle representation. The
 * existing binary reader is reused so both paths agree on validation.
 */
export function parseStl(data: Buffer): TriangleMesh {
  if (!Buffer.isBuffer(data) || data.length === 0) {
    throw new StepInputError("STL input is empty.");
  }
  if (isBinaryStl(data)) {
    try {
      return readBinaryStl(data);
    } catch (error) {
      throw new StepInputError(`Invalid binary STL: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const text = data.toString("utf8");
  if (!/^\s*solid\b/.test(text)) {
    throw new StepInputError("Input is neither a binary STL nor an ASCII STL.");
  }

  const coordinates: number[] = [];
  let triangleCount = 0;
  ASCII_FACET.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ASCII_FACET.exec(text)) !== null) {
    if (triangleCount >= MAX_TRIANGLES) {
      throw new StepInputError(`ASCII STL exceeds the ${MAX_TRIANGLES} triangle limit.`);
    }
    for (let index = 4; index < 13; index += 1) {
      const value = Number(match[index]);
      if (!Number.isFinite(value)) {
        throw new StepInputError(`ASCII STL facet ${triangleCount + 1} has a non-finite coordinate.`);
      }
      coordinates.push(value);
    }
    triangleCount += 1;
  }
  if (triangleCount === 0) {
    throw new StepInputError("ASCII STL contains no facets.");
  }
  return { coordinates: Float64Array.from(coordinates), triangleCount };
}
