import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  authenticateToken,
  authorizeRemoteRequest,
  ConcurrencyGate,
  FileAuditSink,
  FileTokenStore,
  issueToken,
  MemoryAuditSink,
  MemoryTokenStore,
  missingScopes,
  operationAllowed,
  operationsForScopes,
  OPERATION_SCOPES,
  parseToken,
  RateLimiter,
  resolveLimits,
  revokeToken,
  SCOPES,
  type Scope,
  type TokenStore,
} from "../index";
import { OPERATION_NAMES } from "../../contracts";

const READER: Scope[] = ["cad:read"];
const RENDERER: Scope[] = ["cad:read", "cad:render", "cad:write"];

async function issue(store: TokenStore, scopes: string[], workspace = "/tmp/ws") {
  return issueToken(store, { label: "test", subject: "owner@example", scopes, workspace });
}

describe("scope table", () => {
  test("covers every operation exactly once", () => {
    for (const name of OPERATION_NAMES) {
      expect(Array.isArray(OPERATION_SCOPES[name])).toBe(true);
    }
    expect(Object.keys(OPERATION_SCOPES).sort()).toEqual([...OPERATION_NAMES].sort());
  });

  test("every declared scope is a known scope", () => {
    const used = new Set(Object.values(OPERATION_SCOPES).flat());
    for (const scope of used) expect(SCOPES).toContain(scope);
  });

  test("discovery needs a token but no scope; a write needs cad:write", () => {
    expect(operationsForScopes([])).toContain("capabilities");
    expect(operationAllowed([], "render")).toBe(false);
    expect(operationAllowed(READER, "inspect")).toBe(true);
    expect(operationAllowed(READER, "render")).toBe(false);
    expect(missingScopes(READER, "rebuild")).toEqual(["cad:render", "cad:write"]);
  });

  test("a two-scope operation needs both scopes", () => {
    expect(operationAllowed(["jobs:write"], "job.repair")).toBe(false);
    expect(operationAllowed(["jobs:write", "cad:repair"], "job.repair")).toBe(true);
  });
});

describe("token issue, authenticate, revoke, expire", () => {
  test("issues a parseable token and stores only a hash", async () => {
    const store = new MemoryTokenStore();
    const { token, record } = await issue(store, RENDERER);
    const parsed = parseToken(token);
    expect(parsed?.id).toBe(record.id);
    expect(token).not.toContain(record.secretHash);
    const stored = await store.get(record.id);
    expect(stored?.secretHash).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(stored)).not.toContain(parsed!.secret);
  });

  test("authenticates the issued token and rejects a wrong secret", async () => {
    const store = new MemoryTokenStore();
    const { token, record } = await issue(store, RENDERER);
    expect((await authenticateToken(store, token)).ok).toBe(true);
    const tampered = token.slice(0, -1) + (token.endsWith("A") ? "B" : "A");
    const result = await authenticateToken(store, tampered);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("mismatch");
    expect((await authenticateToken(store, "ascad_short_" + "x".repeat(40))).ok).toBe(false);
    expect((await authenticateToken(store, "not-a-token")).ok).toBe(false);
    expect(record.id).toMatch(/^[a-f0-9]{16}$/);
  });

  test("a revoked token stops authenticating and stays revoked", async () => {
    const store = new MemoryTokenStore();
    const { token, record } = await issue(store, RENDERER);
    await revokeToken(store, record.id);
    const result = await authenticateToken(store, token);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("revoked");
    const again = await revokeToken(store, record.id);
    expect(again.revokedAt).toBeTruthy();
  });

  test("an expired token stops authenticating", async () => {
    const store = new MemoryTokenStore();
    const issued = await issueToken(store, {
      label: "test",
      subject: "owner",
      scopes: RENDERER,
      workspace: "/tmp/ws",
      expiresInMs: 1_000,
    });
    const before = await authenticateToken(store, issued.token, new Date(Date.parse(issued.record.createdAt) + 500));
    expect(before.ok).toBe(true);
    const after = await authenticateToken(store, issued.token, new Date(Date.parse(issued.record.createdAt) + 1_500));
    expect(after.ok).toBe(false);
    if (!after.ok) expect(after.reason).toBe("expired");
  });

  test("rejects an unknown scope and an empty scope set", async () => {
    const store = new MemoryTokenStore();
    await expect(issue(store, ["cad:read", "cad:admin"])).rejects.toThrow(/Unknown scope/);
    await expect(issue(store, [])).rejects.toThrow(/at least one scope/);
  });

  test("limits are clamped into the supported range", () => {
    expect(resolveLimits({ requestsPerMinute: 0 }).requestsPerMinute).toBe(1);
    expect(resolveLimits({ requestsPerMinute: 10_000_000 }).requestsPerMinute).toBe(6_000);
    expect(resolveLimits({ maxConcurrent: 100 }).maxConcurrent).toBe(16);
    expect(resolveLimits({}).timeoutMs).toBe(120_000);
  });

  test("the file store round-trips records and never writes a plaintext secret", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-auth-"));
    const file = path.join(directory, "tokens.json");
    const store = new FileTokenStore(file);
    const { token, record } = await issue(store, RENDERER, directory);
    const raw = await fs.readFile(file, "utf8");
    expect(raw).not.toContain(parseToken(token)!.secret);
    expect((await new FileTokenStore(file).get(record.id))?.subject).toBe("owner@example");
    expect((await authenticateToken(new FileTokenStore(file), token)).ok).toBe(true);
    await fs.rm(directory, { recursive: true, force: true });
  });
});

describe("limits and audit", () => {
  test("the rate limiter counts per key per minute", () => {
    const limiter = new RateLimiter();
    expect(limiter.check("a", 2, 1_000).allowed).toBe(true);
    expect(limiter.check("a", 2, 1_500).allowed).toBe(true);
    const third = limiter.check("a", 2, 2_000);
    expect(third.allowed).toBe(false);
    expect(third.retryAfterSeconds).toBeGreaterThan(0);
    expect(limiter.check("b", 2, 2_000).allowed).toBe(true);
    expect(limiter.check("a", 2, 61_000).allowed).toBe(true);
  });

  test("the concurrency gate releases exactly once", () => {
    const gate = new ConcurrencyGate();
    const first = gate.acquire("a", 1);
    expect(first).not.toBeNull();
    expect(gate.acquire("a", 1)).toBeNull();
    expect(gate.count("a")).toBe(1);
    first!();
    first!();
    expect(gate.count("a")).toBe(0);
    expect(gate.acquire("a", 1)).not.toBeNull();
  });

  test("a request without a token is refused with a challenge and audited", async () => {
    const audit = new MemoryAuditSink();
    const result = await authorizeRemoteRequest(new Request("http://127.0.0.1/mcp", { method: "POST" }), {
      store: new MemoryTokenStore(),
      audit,
      resourceMetadataUrl: "http://127.0.0.1/.well-known/oauth-protected-resource",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(401);
      expect(result.headers?.["www-authenticate"]).toContain("resource_metadata");
    }
    expect(audit.entries.at(-1)?.reason).toBe("no-token");
  });

  test("an unknown token and a revoked token report the same message", async () => {
    const store = new MemoryTokenStore();
    const { token, record } = await issue(store, RENDERER);
    await revokeToken(store, record.id);
    const audit = new MemoryAuditSink();
    const revoked = await authorizeRemoteRequest(
      new Request("http://127.0.0.1/mcp", { method: "POST", headers: { authorization: "Bearer " + token } }),
      { store, audit },
    );
    const unknown = await authorizeRemoteRequest(
      new Request("http://127.0.0.1/mcp", { method: "POST", headers: { authorization: "Bearer ascad_deadbeefdeadbeef_" + "y".repeat(43) } }),
      { store, audit },
    );
    expect(revoked.ok).toBe(false);
    expect(unknown.ok).toBe(false);
    if (!revoked.ok && !unknown.ok) {
      expect(revoked.error.message).toBe(unknown.error.message);
      expect(revoked.status).toBe(401);
    }
    expect(audit.entries.map((entry) => entry.reason)).toContain("revoked");
    expect(audit.entries.map((entry) => entry.reason)).toContain("unknown");
  });

  test("origin, body size and rate limit are enforced for an authenticated token", async () => {
    const store = new MemoryTokenStore();
    const issued = await issueToken(store, {
      label: "t",
      subject: "owner",
      scopes: RENDERER,
      workspace: "/tmp/ws",
      limits: { requestsPerMinute: 1, maxBodyBytes: 2_048 },
    });
    const headers = { authorization: "Bearer " + issued.token };
    const audit = new MemoryAuditSink();
    const limiter = new RateLimiter();

    const badOrigin = await authorizeRemoteRequest(
      new Request("http://127.0.0.1/mcp", { method: "POST", headers: { ...headers, origin: "https://evil.example" } }),
      { store, audit, limiter, allowedOrigins: ["https://allowed.example"] },
    );
    expect(badOrigin.ok).toBe(false);
    if (!badOrigin.ok) expect(badOrigin.status).toBe(403);

    const big = await authorizeRemoteRequest(
      new Request("http://127.0.0.1/mcp", { method: "POST", headers: { ...headers, "content-length": "5000" } }),
      { store, audit, limiter, allowedOrigins: ["https://allowed.example"] },
    );
    expect(big.ok).toBe(false);
    if (!big.ok) expect(big.status).toBe(413);

    const first = await authorizeRemoteRequest(
      new Request("http://127.0.0.1/mcp", { method: "POST", headers }),
      { store, audit, limiter, allowedOrigins: [] },
    );
    expect(first.ok).toBe(true);
    if (first.ok) first.auth.releaseBudget();

    const second = await authorizeRemoteRequest(
      new Request("http://127.0.0.1/mcp", { method: "POST", headers }),
      { store, audit, limiter, allowedOrigins: [] },
    );
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.status).toBe(429);
      expect(second.headers?.["retry-after"]).toBeTruthy();
    }
  });

  test("the audit sink never receives a secret", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-audit-"));
    const file = path.join(directory, "audit.jsonl");
    const store = new MemoryTokenStore();
    const { token } = await issue(store, RENDERER);
    const result = await authorizeRemoteRequest(
      new Request("http://127.0.0.1/mcp", { method: "POST", headers: { authorization: "Bearer " + token } }),
      { store, audit: new FileAuditSink(file), allowedOrigins: [] },
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      await result.auth.audit({ operation: "inspect", status: 200, durationMs: 3 });
      result.auth.releaseBudget();
    }
    const raw = await fs.readFile(file, "utf8");
    expect(raw).toContain("\"operation\":\"inspect\"");
    expect(raw).not.toContain(parseToken(token)!.secret);
    expect(raw).not.toContain(token);
    await fs.rm(directory, { recursive: true, force: true });
  });
});
