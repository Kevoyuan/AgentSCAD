#!/usr/bin/env bun
import { createHash } from "node:crypto";
import path from "node:path";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { AgentScadError, failureResponse, OPERATIONS, type OperationName } from "@/lib/core/contracts";
import { runOperation } from "@/lib/core/run-operation";
import {
  authorizeRemoteRequest,
  ConcurrencyGate,
  FileAuditSink,
  FileTokenStore,
  MemoryAuditSink,
  missingScopes,
  operationAllowed,
  RateLimiter,
  SCOPES,
  type AuditSink,
  type TokenStore,
} from "@/lib/core/auth";
import { createAgentScadMcpServer, profileOperations } from "./tools";

/**
 * Remote MCP over Streamable HTTP (Phase 8).
 *
 * Disabled by default: without `AGENTSCAD_REMOTE_MCP=1` the endpoint answers
 * 404 and nothing is authenticated. When it is enabled every request must
 * carry a scoped bearer token, and the token decides
 *
 * - which tools exist at all (a tool the token cannot call is never listed),
 * - which single workspace root every path is resolved against,
 * - the per-token rate limit, concurrency budget, timeout budget and body cap.
 *
 * The transport is stateless: one server and one transport per request, so a
 * token never shares MCP session state with another token.
 *
 * Authentication follows the MCP authorization model: a bearer token in the
 * `Authorization` header, an RFC 9728 protected-resource metadata document at
 * `/.well-known/oauth-protected-resource`, and a `WWW-Authenticate` challenge
 * on 401. This process is a resource server only: it does not run an
 * authorization server and issues no token by itself (see
 * `scripts/auth/tokens.ts`).
 */

export const REMOTE_ENABLED_ENV = "AGENTSCAD_REMOTE_MCP";
export const REMOTE_HOST_ENV = "AGENTSCAD_REMOTE_MCP_HOST";
export const REMOTE_PORT_ENV = "AGENTSCAD_REMOTE_MCP_PORT";
export const REMOTE_STORE_ENV = "AGENTSCAD_AUTH_STORE";
export const REMOTE_AUDIT_ENV = "AGENTSCAD_AUDIT_LOG";
export const REMOTE_ORIGINS_ENV = "AGENTSCAD_REMOTE_ALLOWED_ORIGINS";
export const REMOTE_ALLOW_MANAGED_ENV = "AGENTSCAD_REMOTE_ALLOW_MANAGED";
export const REMOTE_PROFILE_ENV = "AGENTSCAD_REMOTE_MCP_PROFILE";

export interface RemoteMcpOptions {
  /** Remote MCP is off unless this is true. */
  enabled: boolean;
  store: TokenStore;
  audit?: AuditSink;
  /** Allowed browser origins; empty means no Origin header is accepted. */
  allowedOrigins?: readonly string[];
  /** Server-wide body cap in bytes. */
  maxBodyBytes?: number;
  /** Tool profile the token's scopes are intersected with. */
  profile?: string;
  /** Allow operations that need a model provider or the database. */
  allowManaged?: boolean;
  /** Public base URL advertised in the metadata document. */
  publicUrl?: string;
  now?: () => number;
  limiter?: RateLimiter;
  gate?: ConcurrencyGate;
}

export interface RemoteMcpApp {
  fetch(request: Request): Promise<Response>;
}

function jsonRpcError(code: number, message: string): string {
  return JSON.stringify({ jsonrpc: "2.0", id: null, error: { code, message } });
}

export function operationsForToken(options: RemoteMcpOptions, scopes: readonly string[]): OperationName[] {
  return profileOperations(options.profile ?? "full").filter((operation) => {
    const definition = OPERATIONS[operation];
    if (!definition.interfaces.mcp) return false;
    if (!options.allowManaged && (definition.modelWhen || definition.requiresLLM || definition.requiresDatabase)) return false;
    return operationAllowed(scopes, operation);
  });
}

function resourceMetadata(options: RemoteMcpOptions): Record<string, unknown> {
  const resource = options.publicUrl ?? "http://127.0.0.1/mcp";
  return {
    resource,
    bearer_methods_supported: ["header"],
    scopes_supported: [...SCOPES],
    resource_documentation: "https://modelcontextprotocol.io/specification",
    // No authorization_servers entry: this process issues no token itself.
    token_issuance: "out-of-band",
  };
}

export function createRemoteMcpApp(options: RemoteMcpOptions): RemoteMcpApp {
  const audit = options.audit ?? new MemoryAuditSink();
  const limiter = options.limiter ?? new RateLimiter();
  const gate = options.gate ?? new ConcurrencyGate();
  const now = options.now ?? (() => Date.now());
  const resourceMetadataUrl = (options.publicUrl ?? "") + "/.well-known/oauth-protected-resource";

  return {
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      const pathname = url.pathname;

      if (pathname === "/healthz") {
        return Response.json({ status: "ok", remoteMcp: options.enabled ? "enabled" : "disabled" });
      }

      if (pathname === "/.well-known/oauth-protected-resource") {
        if (!options.enabled) return new Response("Not found", { status: 404 });
        return Response.json(resourceMetadata(options), {
          headers: { "cache-control": "public, max-age=300" },
        });
      }

      if (pathname !== "/mcp") {
        return new Response(jsonRpcError(-32601, "Not found: " + pathname), {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      }

      if (!options.enabled) {
        return new Response(
          jsonRpcError(-32000, "Remote MCP is disabled. Set " + REMOTE_ENABLED_ENV + "=1 and restart the server to enable it."),
          { status: 404, headers: { "content-type": "application/json" } },
        );
      }

      if (request.method !== "POST" && request.method !== "GET" && request.method !== "DELETE") {
        return new Response(jsonRpcError(-32000, "Method not allowed: " + request.method), {
          status: 405,
          headers: { "content-type": "application/json", allow: "GET, POST, DELETE" },
        });
      }

      const guard = await authorizeRemoteRequest(request, {
        store: options.store,
        audit,
        limiter,
        gate,
        now,
        allowedOrigins: options.allowedOrigins ?? [],
        ...(options.maxBodyBytes === undefined ? {} : { maxBodyBytes: options.maxBodyBytes }),
        ...(options.publicUrl ? { resourceMetadataUrl } : {}),
      });

      if (!guard.ok) {
        return new Response(jsonRpcError(guard.error.code, guard.error.message), {
          status: guard.status,
          headers: { "content-type": "application/json", ...(guard.headers ?? {}) },
        });
      }

      const auth = guard.auth;
      try {
        const operations = operationsForToken(options, auth.scopes);
        const server = await createAgentScadMcpServer({
          workspace: auth.workspace,
          operations,
          resources: operationAllowed(auth.scopes, "inspect"),
          run: async (operation, args, signal) => {
            const missing = missingScopes(auth.scopes, operation);
            if (missing.length > 0) {
              await auth.audit({ operation, outcome: "denied", status: 403, reason: "scope" });
              return failureResponse(
                operation,
                new AgentScadError({
                  code: "AUTH_FAILED",
                  stage: "transport",
                  message: "This token may not call \"" + operation + "\".",
                  recoverable: false,
                  details: { missingScopes: missing },
                }),
                "transport",
                { workspace: auth.workspace, durationMs: 0 },
              );
            }
            const startedAt = Date.now();
            const requested = typeof (args as { timeoutMs?: unknown } | null)?.timeoutMs === "number"
              ? (args as { timeoutMs: number }).timeoutMs
              : auth.limits.timeoutMs;
            const response = await runOperation(operation, args ?? {}, {
              workspace: auth.workspace,
              // Never inherit a shared CLI owner when managed operations are enabled.
              env: {
                ...process.env,
                AGENTSCAD_HEADLESS_OWNER: createHash("sha256").update("remote-mcp:" + auth.token.id).digest("hex"),
              },
              timeoutMs: Math.min(auth.limits.timeoutMs, requested),
              ...(signal ? { signal } : {}),
            });
            await auth.audit({
              operation,
              outcome: response.errors.length > 0 ? "error" : "allowed",
              status: 200,
              durationMs: Date.now() - startedAt,
              ...(response.errors[0] ? { reason: response.errors[0].code } : {}),
            });
            return response;
          },
        });

        const transport = new WebStandardStreamableHTTPServerTransport({
          // Stateless: no session id is issued and no session state is shared
          // between two tokens.
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
          maxRequestBodySize: Math.min(auth.limits.maxBodyBytes, options.maxBodyBytes ?? auth.limits.maxBodyBytes),
        });

        await server.connect(transport);
        const response = await transport.handleRequest(request, {
          authInfo: {
            token: "redacted",
            clientId: auth.token.id,
            scopes: [...auth.scopes],
            ...(auth.token.expiresAt ? { expiresAt: Math.floor(Date.parse(auth.token.expiresAt) / 1000) } : {}),
            extra: { subject: auth.token.subject, workspace: auth.workspace },
          },
        });
        await auth.audit({ outcome: "allowed", status: response.status });
        return response;
      } catch (error) {
        await auth.audit({ outcome: "error", status: 500, reason: "internal" });
        return new Response(
          jsonRpcError(-32603, "Internal server error: " + (error instanceof Error ? error.message : String(error))),
          { status: 500, headers: { "content-type": "application/json" } },
        );
      } finally {
        auth.releaseBudget();
      }
    },
  };
}

function envList(value: string | undefined): string[] {
  return (value ?? "").split(",").map((entry) => entry.trim()).filter((entry) => entry.length > 0);
}

/** Start the remote server. Refuses to start when remote MCP is not enabled. */
export async function startRemoteMcpServer(): Promise<{ port: number; hostname: string; stop: () => void }> {
  if (process.env[REMOTE_ENABLED_ENV] !== "1") {
    throw new Error(
      "Remote MCP is disabled. Set " + REMOTE_ENABLED_ENV + "=1 to enable it, and configure " + REMOTE_STORE_ENV + ".",
    );
  }
  const storeFile = process.env[REMOTE_STORE_ENV];
  if (!storeFile) {
    throw new Error(REMOTE_STORE_ENV + " must name the token store file.");
  }
  const hostname = process.env[REMOTE_HOST_ENV] ?? "127.0.0.1";
  const port = Number(process.env[REMOTE_PORT_ENV] ?? "3939");
  const publicUrl = process.env.AGENTSCAD_REMOTE_PUBLIC_URL ?? "http://" + hostname + ":" + port + "/mcp";
  const app = createRemoteMcpApp({
    enabled: true,
    store: new FileTokenStore(path.resolve(storeFile)),
    audit: process.env[REMOTE_AUDIT_ENV]
      ? new FileAuditSink(path.resolve(process.env[REMOTE_AUDIT_ENV]))
      : new MemoryAuditSink(),
    allowedOrigins: envList(process.env[REMOTE_ORIGINS_ENV]),
    allowManaged: process.env[REMOTE_ALLOW_MANAGED_ENV] === "1",
    profile: process.env[REMOTE_PROFILE_ENV] ?? "full",
    publicUrl,
  });

  const server = Bun.serve({ hostname, port, fetch: (request) => app.fetch(request) });
  process.stderr.write("agentscad remote mcp listening on http://" + hostname + ":" + server.port + "/mcp\n");
  return { port: server.port ?? port, hostname, stop: () => server.stop(true) };
}

if (import.meta.main) {
  startRemoteMcpServer().catch((error: unknown) => {
    process.stderr.write("agentscad remote mcp failed: " + (error instanceof Error ? error.message : String(error)) + "\n");
    process.exitCode = 1;
  });
}
