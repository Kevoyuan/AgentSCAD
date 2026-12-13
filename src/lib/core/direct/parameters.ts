import fs from "node:fs/promises";
import {
  AgentScadError,
  type OperationContext,
  type OperationInput,
} from "@/lib/core/contracts";
import type { OperationOutcome } from "@/lib/core/handler";
import { resolveWorkspacePath, workspaceRelative } from "@/lib/core/workspace/paths";
import { extractParameterDefsFromScad } from "@/lib/tools/scad-parameter-extractor";
import { writeScadParameters } from "@/lib/tools/scad-parameter-writer";
import { formatOpenScadDefinition } from "@/lib/tools/scad-definitions";
import { artifactRefFor, assertTargetWritable, loadSource, sha256Of } from "./common";

export interface ParameterChange {
  name: string;
  previous: string | null;
  next: string;
}

export interface ExtractParametersResult {
  parameters: ReturnType<typeof extractParameterDefsFromScad>;
  sourceSha256: string;
}

export interface UpdateParametersResult {
  changed: ParameterChange[];
  /** Present only when the caller did not ask for an output file. */
  source?: string;
  path?: string;
  sha256: string;
}

const MASK = /\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|"(?:\\[\s\S]|[^"\\])*"/g;
const ASSIGNMENT = /(?:^|[;\n\r}])[\t ]*([A-Za-z_$][A-Za-z0-9_$]*)\s*=(?!=)/g;

/**
 * Top-level assignment names with their current right-hand side.
 *
 * This mirrors the masking and scope rules of the parameter writer so that
 * "strict" can refuse to append a variable the source does not declare.
 */
export function topLevelAssignments(source: string): Map<string, string> {
  const masked = source.replace(MASK, (match) => match.replace(/[^\r\n]/g, " "));
  const topLevel = new Uint8Array(masked.length + 1);
  let braces = 0;
  let parentheses = 0;
  let brackets = 0;
  for (let index = 0; index < masked.length; index += 1) {
    topLevel[index] = Number(braces === 0 && parentheses === 0 && brackets === 0);
    const character = masked[index];
    if (character === "{") braces += 1;
    if (character === "}") braces -= 1;
    if (character === "(") parentheses += 1;
    if (character === ")") parentheses -= 1;
    if (character === "[") brackets += 1;
    if (character === "]") brackets -= 1;
  }

  const found = new Map<string, string>();
  ASSIGNMENT.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ASSIGNMENT.exec(masked)) !== null) {
    const start = match.index + match[0].length;
    if (!topLevel[start - 1]) continue;
    const end = masked.indexOf(";", start);
    if (end < 0) continue;
    if (!found.has(match[1])) found.set(match[1], source.slice(start, end).trim());
  }
  return found;
}

export async function extractParametersHandler(
  input: OperationInput<"parameters.extract">,
  ctx: OperationContext,
): Promise<OperationOutcome<ExtractParametersResult>> {
  const loaded = await loadSource(input, ctx);
  return {
    result: {
      parameters: extractParameterDefsFromScad(loaded.text),
      sourceSha256: loaded.sha256,
    },
    backend: "none",
  };
}

export async function updateParametersHandler(
  input: OperationInput<"parameters.update">,
  ctx: OperationContext,
): Promise<OperationOutcome<UpdateParametersResult>> {
  const loaded = await loadSource(input, ctx);
  const current = topLevelAssignments(loaded.text);

  if (input.strict) {
    const missing = Object.keys(input.values).filter((name) => !current.has(name));
    if (missing.length > 0) {
      throw new AgentScadError({
        code: "PARAMETER_INVALID",
        stage: "parameters",
        message: "Strict mode: the source does not declare " + missing.join(", ") + ".",
        recoverable: true,
        details: { missing },
        suggestions: ["Drop strict to append the value, or declare the parameter in the source."],
      });
    }
  }

  let next: string;
  try {
    next = writeScadParameters(loaded.text, input.values);
  } catch (error) {
    throw new AgentScadError({
      code: "PARAMETER_INVALID",
      stage: "parameters",
      message: error instanceof Error ? error.message : String(error),
      recoverable: true,
      cause: error,
    });
  }

  const changed: ParameterChange[] = Object.entries(input.values).map(([name, value]) => ({
    name,
    previous: current.get(name) ?? null,
    next: formatOpenScadDefinition(value) ?? String(value),
  }));

  if (!input.outputPath) {
    return {
      result: { changed, source: next, sha256: sha256Of(next) },
      backend: "none",
    };
  }

  const target = await resolveWorkspacePath(ctx, input.outputPath);
  await assertTargetWritable(ctx, target, input.overwrite);
  await fs.writeFile(target, next, "utf8");
  return {
    result: {
      changed,
      path: await workspaceRelative(ctx, target),
      sha256: sha256Of(next),
    },
    artifacts: [await artifactRefFor(ctx, "scad", target, "text/plain")],
    backend: "none",
  };
}
