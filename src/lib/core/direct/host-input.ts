import { AgentScadError, type OperationContext } from "../contracts";
import { loadSource } from "./common";

export function invalidHost(message: string): never {
  throw new AgentScadError({ code: "INVALID_INPUT", stage: "input", message, recoverable: true });
}

export async function readHostJson(sourcePath: string, ctx: OperationContext) {
  const { text } = await loadSource({ sourcePath }, ctx);
  try {
    return JSON.parse(text);
  } catch {
    return invalidHost("Expected a JSON object in " + sourcePath);
  }
}

export async function hostSource(input: {source?: string; sourcePath?: string}, ctx: OperationContext) {
  if (input.source === undefined && input.sourcePath === undefined) return;
  if (input.source !== undefined && input.sourcePath !== undefined) invalidHost("Choose source or sourcePath.");
  const { text } = await loadSource(input, ctx);
  if (!text.trim()) invalidHost("Empty host source.");
  return text;
}
