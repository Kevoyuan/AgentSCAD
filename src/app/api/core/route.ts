import { NextRequest } from "next/server";
import { exitCodeForResponse, getOperation } from "@/lib/core/contracts";
import { runOperation } from "@/lib/core/run-operation";

/**
 * HTTP surface for the headless core.
 *
 * One route, one envelope: `GET` lists the operations and `POST` runs one, so
 * the HTTP client is the same contract as the SDK, the CLI and MCP.
 *
 * Boundaries, deliberately narrower than the local interfaces:
 *
 * - **Disabled without a token.** `AGENTSCAD_CORE_TOKEN` must be set and sent as
 *   `Authorization: Bearer`. There is no development bypass and `API_SECRET` is
 *   not accepted: that is an administrator token and must not be handed to an
 *   external agent.
 * - **No implicit workspace.** `AGENTSCAD_CORE_WORKSPACE` must name the directory
 *   the server may touch; without it the route reports CAPABILITY_UNAVAILABLE
 *   instead of exposing the server's working directory.
 * - **Local-only operations stay local.** An operation whose contract declares
 *   `http: false` (watch mode) is refused.
 * - **Managed operations are opt-in.** An operation that needs a model or the
 *   database is refused unless `AGENTSCAD_CORE_ALLOW_MANAGED=1`, so enabling
 *   this route does not silently allow provider spend.
 */

const CORE_TOKEN_ENV = "AGENTSCAD_CORE_TOKEN";
const CORE_WORKSPACE_ENV = "AGENTSCAD_CORE_WORKSPACE";
const ALLOW_MANAGED_ENV = "AGENTSCAD_CORE_ALLOW_MANAGED";

const STATUS_BY_EXIT: Record<number, number> = {
  0: 200,
  1: 500,
  2: 400,
  3: 503,
  4: 422,
  5: 422,
  6: 422,
  7: 504,
  8: 401,
  9: 499,
  10: 409,
};

function refusal(code: string, message: string, status: number, suggestions: string[] = []): Response {
  return Response.json(
    {
      schemaVersion: 1,
      operation: "core",
      success: false,
      status: "FAILED",
      result: null,
      artifacts: [],
      evidence: [],
      warnings: [],
      errors: [{ code, stage: "transport", message, recoverable: true, ...(suggestions.length > 0 ? { suggestions } : {}) }],
    },
    { status },
  );
}

function authorized(request: Request): boolean {
  const token = process.env[CORE_TOKEN_ENV];
  if (!token) return false;
  return request.headers.get("authorization") === "Bearer " + token;
}

async function handle(request: Request, operation: string | null, input: unknown): Promise<Response> {
  if (!authorized(request)) {
    return refusal(
      "AUTH_FAILED",
      process.env[CORE_TOKEN_ENV]
        ? "A valid bearer token is required."
        : "The core HTTP route is disabled: " + CORE_TOKEN_ENV + " is not set.",
      401,
      ["Set " + CORE_TOKEN_ENV + " on the server and send it as Authorization: Bearer."],
    );
  }

  const workspace = process.env[CORE_WORKSPACE_ENV];
  if (!workspace) {
    return refusal(
      "CAPABILITY_UNAVAILABLE",
      CORE_WORKSPACE_ENV + " is not set, so the route has no workspace to operate in.",
      503,
      ["Set " + CORE_WORKSPACE_ENV + " to the directory the server may read and write."],
    );
  }

  if (operation === null) {
    const response = await runOperation("tools.list", {}, { workspace });
    return Response.json(response, { status: STATUS_BY_EXIT[exitCodeForResponse(response)] ?? 500 });
  }

  let definition;
  try {
    definition = getOperation(operation);
  } catch {
    return refusal("INVALID_ARGUMENTS", "Unknown operation \"" + operation + "\".", 400, ["GET this route to list the operations."]);
  }

  if (!definition.interfaces.http) {
    return refusal("NOT_IMPLEMENTED", "Operation \"" + operation + "\" is not exposed over HTTP.", 400, [
      "Use the SDK, the CLI or the local MCP server for this operation.",
    ]);
  }

  const managed = Boolean(definition.modelWhen) || definition.requiresLLM || definition.requiresDatabase;
  if (managed && process.env[ALLOW_MANAGED_ENV] !== "1") {
    return refusal("NOT_IMPLEMENTED", "Operation \"" + operation + "\" needs a model or the database and is disabled on this route.", 403, [
      "Set " + ALLOW_MANAGED_ENV + "=1 to allow managed operations over HTTP.",
    ]);
  }

  const response = await runOperation(operation, input, { workspace });
  return Response.json(response, { status: STATUS_BY_EXIT[exitCodeForResponse(response)] ?? 500 });
}

export async function GET(request: NextRequest): Promise<Response> {
  return handle(request, null, {});
}

export async function POST(request: NextRequest): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return refusal("INVALID_INPUT", "The request body must be JSON.", 400);
  }

  const payload = (body ?? {}) as { operation?: unknown; input?: unknown };
  if (typeof payload.operation !== "string" || payload.operation.length === 0) {
    return refusal("INVALID_ARGUMENTS", "Provide an operation name.", 400, ["Body shape: { \"operation\": \"render\", \"input\": { ... } }"]);
  }
  return handle(request, payload.operation, payload.input ?? {});
}
