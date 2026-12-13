import fs from "node:fs/promises";
import path from "node:path";
import { authenticateToken, type TokenRecord, type TokenStore } from "./tokens";
import type { Scope } from "./scopes";

/**
 * Request guard for the remote surfaces.
 *
 * Order matters: authentication first, then the cheap limits (rate, origin,
 * declared body size), then the concurrency budget. Nothing here reads a
 * request body, so an unauthenticated caller can never make the server buffer
 * one.
 */

export interface AuditEntry {
  timestamp: string;
  tokenId: string | null;
  subject: string | null;
  method: string;
  path: string;
  operation: string | null;
  outcome: "allowed" | "denied" | "error";
  status: number;
  reason?: string;
  durationMs?: number;
  bytes?: number;
}

export interface AuditSink {
  write(entry: AuditEntry): Promise<void>;
}

/** Append-only JSON Lines audit log. Never receives a secret. */
export class FileAuditSink implements AuditSink {
  constructor(private readonly file: string) {}

  async write(entry: AuditEntry): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    await fs.appendFile(this.file, JSON.stringify(entry) + "\n", "utf8");
  }
}

export class MemoryAuditSink implements AuditSink {
  readonly entries: AuditEntry[] = [];

  async write(entry: AuditEntry): Promise<void> {
    this.entries.push(entry);
  }
}

export class NoopAuditSink implements AuditSink {
  async write(): Promise<void> {
    /* auditing disabled by the operator */
  }
}

interface Window {
  startedAt: number;
  count: number;
}

/** Fixed-window rate limiter, one window per key per minute. */
export class RateLimiter {
  private readonly windows = new Map<string, Window>();

  check(key: string, limitPerMinute: number, now: number): { allowed: boolean; remaining: number; retryAfterSeconds: number } {
    const windowMs = 60_000;
    const existing = this.windows.get(key);
    const window = existing && now - existing.startedAt < windowMs
      ? existing
      : { startedAt: now, count: 0 };
    window.count += 1;
    this.windows.set(key, window);
    const remaining = Math.max(0, limitPerMinute - window.count);
    return {
      allowed: window.count <= limitPerMinute,
      remaining,
      retryAfterSeconds: Math.max(1, Math.ceil((window.startedAt + windowMs - now) / 1000)),
    };
  }

  reset(): void {
    this.windows.clear();
  }
}

/** Per-key in-flight budget. The caller must always release. */
export class ConcurrencyGate {
  private readonly inFlight = new Map<string, number>();

  acquire(key: string, max: number): (() => void) | null {
    const current = this.inFlight.get(key) ?? 0;
    if (current >= max) return null;
    this.inFlight.set(key, current + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const value = (this.inFlight.get(key) ?? 1) - 1;
      if (value <= 0) this.inFlight.delete(key);
      else this.inFlight.set(key, value);
    };
  }

  count(key: string): number {
    return this.inFlight.get(key) ?? 0;
  }
}

export interface RemoteGuardOptions {
  store: TokenStore;
  audit: AuditSink;
  limiter?: RateLimiter;
  gate?: ConcurrencyGate;
  now?: () => number;
  /**
   * Allowed `Origin` header values. An empty list means no browser origin is
   * accepted: a request that carries an Origin header is refused. A request
   * without an Origin header (a non-browser MCP client) is always allowed.
   */
  allowedOrigins?: readonly string[];
  /** Server-wide body cap; a token's own cap can only lower it. */
  maxBodyBytes?: number;
  /** Resource metadata URL advertised in `WWW-Authenticate`. */
  resourceMetadataUrl?: string;
}

export interface AuthorizedRequest {
  token: TokenRecord;
  scopes: readonly Scope[];
  workspace: string;
  limits: TokenRecord["limits"];
  releaseBudget: () => void;
  audit: (entry: Partial<AuditEntry>) => Promise<void>;
}

export type GuardResult =
  | { ok: true; auth: AuthorizedRequest }
  | { ok: false; status: number; headers?: Record<string, string>; error: { code: number; message: string } };

/** JSON-RPC error body: the MCP client parses this, not an HTML page. */
function jsonRpcError(code: number, message: string): string {
  return JSON.stringify({ jsonrpc: "2.0", id: null, error: { code, message } });
}

export function bearerTokenFrom(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1] : null;
}

export function originAllowed(request: Request, allowedOrigins: readonly string[]): boolean {
  const origin = request.headers.get("origin");
  if (origin === null) return true;
  return allowedOrigins.includes(origin);
}

export async function authorizeRemoteRequest(
  request: Request,
  options: RemoteGuardOptions,
): Promise<GuardResult> {
  const now = options.now ?? (() => Date.now());
  const path = new URL(request.url).pathname;
  const deny = (
    status: number,
    code: number,
    message: string,
    reason: string,
    tokenId: string | null = null,
    subject: string | null = null,
    headers?: Record<string, string>,
  ): GuardResult => {
    void options.audit.write({
      timestamp: new Date(now()).toISOString(),
      tokenId,
      subject,
      method: request.method,
      path,
      operation: null,
      outcome: "denied",
      status,
      reason,
    });
    return { ok: false, status, ...(headers ? { headers } : {}), error: { code, message } };
  };

  const presented = bearerTokenFrom(request);
  if (!presented) {
    const challenge = options.resourceMetadataUrl
      ? { "www-authenticate": 'Bearer resource_metadata="' + options.resourceMetadataUrl + '"' }
      : { "www-authenticate": "Bearer" };
    return deny(401, -32001, "A bearer token is required.", "no-token", null, null, challenge);
  }

  const authenticated = await authenticateToken(options.store, presented, new Date(now()));
  if (!authenticated.ok) {
    // One message for every failure mode: the reason is audited, not returned.
    const challenge = options.resourceMetadataUrl
      ? { "www-authenticate": 'Bearer error="invalid_token", resource_metadata="' + options.resourceMetadataUrl + '"' }
      : { "www-authenticate": 'Bearer error="invalid_token"' };
    return deny(401, -32001, "The bearer token is invalid, expired or revoked.", authenticated.reason, null, null, challenge);
  }

  const token = authenticated.record;
  if (!originAllowed(request, options.allowedOrigins ?? [])) {
    return deny(403, -32002, "This origin is not allowed.", "origin", token.id, token.subject);
  }

  const declared = Number(request.headers.get("content-length") ?? "0");
  const bodyLimit = Math.min(
    token.limits.maxBodyBytes,
    options.maxBodyBytes ?? token.limits.maxBodyBytes,
  );
  if (Number.isFinite(declared) && declared > bodyLimit) {
    return deny(413, -32003, "The request body exceeds " + bodyLimit + " bytes.", "body-too-large", token.id, token.subject);
  }

  const limiter = options.limiter ?? new RateLimiter();
  const rate = limiter.check(token.id, token.limits.requestsPerMinute, now());
  if (!rate.allowed) {
    return deny(429, -32004, "Rate limit exceeded for this token.", "rate-limit", token.id, token.subject, {
      "retry-after": String(rate.retryAfterSeconds),
    });
  }

  const gate = options.gate ?? new ConcurrencyGate();
  const release = gate.acquire(token.id, token.limits.maxConcurrent);
  if (!release) {
    return deny(429, -32004, "Too many concurrent calls for this token.", "concurrency", token.id, token.subject, {
      "retry-after": "1",
    });
  }

  return {
    ok: true,
    auth: {
      token,
      scopes: token.scopes,
      workspace: token.workspace,
      limits: token.limits,
      releaseBudget: release,
      audit: async (entry) => {
        await options.audit.write({
          timestamp: new Date(now()).toISOString(),
          tokenId: token.id,
          subject: token.subject,
          method: request.method,
          path,
          operation: entry.operation ?? null,
          outcome: entry.outcome ?? "allowed",
          status: entry.status ?? 200,
          ...(entry.reason ? { reason: entry.reason } : {}),
          ...(entry.durationMs === undefined ? {} : { durationMs: entry.durationMs }),
          ...(entry.bytes === undefined ? {} : { bytes: entry.bytes }),
        });
      },
    },
  };
}
