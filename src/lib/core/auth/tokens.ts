import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { SCOPES, isScope, type Scope } from "./scopes";

/**
 * Scoped tokens for the remote surfaces.
 *
 * A token is `ascad_<id>_<secret>`. Only the SHA-256 of the secret is stored,
 * the plaintext is returned once at issue time and is never recoverable. A
 * token binds one subject (owner), one workspace root, a scope set, an
 * optional expiry and its own execution limits.
 */

const TOKEN_PREFIX = "ascad_";
const MAX_LABEL = 120;
const MAX_SUBJECT = 120;

export interface TokenLimits {
  /** Requests per minute for this token. */
  requestsPerMinute: number;
  /** Concurrent in-flight tool calls for this token. */
  maxConcurrent: number;
  /** Upper bound for one operation's timeout, in milliseconds. */
  timeoutMs: number;
  /** Upper bound for one request body, in bytes. */
  maxBodyBytes: number;
}

export interface TokenRecord {
  id: string;
  label: string;
  subject: string;
  scopes: Scope[];
  /** Absolute workspace root this token may read and write. */
  workspace: string;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  /** SHA-256 hex of the secret. */
  secretHash: string;
  limits: TokenLimits;
}

export interface IssueTokenInput {
  label: string;
  subject: string;
  scopes: readonly string[];
  workspace: string;
  expiresInMs?: number;
  limits?: Partial<TokenLimits>;
}

export interface IssuedToken {
  /** The only time the plaintext token is available. */
  token: string;
  record: TokenRecord;
}

export const DEFAULT_LIMITS: TokenLimits = {
  requestsPerMinute: 60,
  maxConcurrent: 2,
  timeoutMs: 120_000,
  maxBodyBytes: 1_048_576,
};

export const LIMIT_BOUNDS = {
  requestsPerMinute: { min: 1, max: 6_000 },
  maxConcurrent: { min: 1, max: 16 },
  timeoutMs: { min: 1_000, max: 600_000 },
  maxBodyBytes: { min: 1_024, max: 16 * 1_048_576 },
} as const;

function clampLimit(name: keyof TokenLimits, value: number | undefined, fallback: number): number {
  const raw = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
  const { min, max } = LIMIT_BOUNDS[name];
  return Math.min(max, Math.max(min, raw));
}

export function resolveLimits(input: Partial<TokenLimits> | undefined): TokenLimits {
  return {
    requestsPerMinute: clampLimit("requestsPerMinute", input?.requestsPerMinute, DEFAULT_LIMITS.requestsPerMinute),
    maxConcurrent: clampLimit("maxConcurrent", input?.maxConcurrent, DEFAULT_LIMITS.maxConcurrent),
    timeoutMs: clampLimit("timeoutMs", input?.timeoutMs, DEFAULT_LIMITS.timeoutMs),
    maxBodyBytes: clampLimit("maxBodyBytes", input?.maxBodyBytes, DEFAULT_LIMITS.maxBodyBytes),
  };
}

export function hashSecret(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

/** Constant-time comparison of two hex digests of equal length. */
export function digestsEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  if (left.length !== right.length || left.length === 0) return false;
  return timingSafeEqual(left, right);
}

export interface TokenStore {
  list(): Promise<TokenRecord[]>;
  get(id: string): Promise<TokenRecord | null>;
  put(record: TokenRecord): Promise<void>;
}

export class MemoryTokenStore implements TokenStore {
  private readonly records = new Map<string, TokenRecord>();

  async list(): Promise<TokenRecord[]> {
    return [...this.records.values()].map((record) => structuredClone(record));
  }

  async get(id: string): Promise<TokenRecord | null> {
    const record = this.records.get(id);
    return record ? structuredClone(record) : null;
  }

  async put(record: TokenRecord): Promise<void> {
    this.records.set(record.id, structuredClone(record));
  }
}

/**
 * JSON-file store. The file holds only hashes; it is written atomically and
 * created with owner-only permissions. This is a single-node store: it is not
 * safe for concurrent writers on a shared filesystem and does not work on an
 * ephemeral serverless filesystem.
 */
export class FileTokenStore implements TokenStore {
  constructor(private readonly file: string) {}

  private async readAll(): Promise<TokenRecord[]> {
    let raw: string;
    try {
      raw = await fs.readFile(this.file, "utf8");
    } catch (error) {
      if ((error as { code?: unknown }).code === "ENOENT") return [];
      throw error;
    }
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { tokens?: unknown }).tokens)) {
      throw new Error("Token store is malformed: " + this.file);
    }
    return (parsed as { tokens: TokenRecord[] }).tokens;
  }

  async list(): Promise<TokenRecord[]> {
    return this.readAll();
  }

  async get(id: string): Promise<TokenRecord | null> {
    return (await this.readAll()).find((record) => record.id === id) ?? null;
  }

  async put(record: TokenRecord): Promise<void> {
    const records = await this.readAll();
    const index = records.findIndex((entry) => entry.id === record.id);
    if (index === -1) records.push(record);
    else records[index] = record;
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const temporary = this.file + ".tmp-" + process.pid;
    await fs.writeFile(temporary, JSON.stringify({ version: 1, tokens: records }, null, 2) + "\n", { mode: 0o600 });
    await fs.rename(temporary, this.file);
  }
}

export function issueToken(store: TokenStore, input: IssueTokenInput, now: Date = new Date()): Promise<IssuedToken> {
  const label = input.label.trim().slice(0, MAX_LABEL);
  const subject = input.subject.trim().slice(0, MAX_SUBJECT);
  if (label.length === 0 || subject.length === 0) {
    throw new Error("A token needs a label and a subject.");
  }
  const scopes = [...new Set(input.scopes)];
  if (scopes.length === 0) throw new Error("A token needs at least one scope.");
  const unknown = scopes.filter((scope) => !isScope(scope));
  if (unknown.length > 0) {
    throw new Error("Unknown scope(s): " + unknown.join(", ") + ". Known scopes: " + SCOPES.join(", ") + ".");
  }
  if (input.expiresInMs !== undefined && (!Number.isFinite(input.expiresInMs) || input.expiresInMs <= 0)) {
    throw new Error("expiresInMs must be a positive number of milliseconds.");
  }

  const id = randomBytes(8).toString("hex");
  const secret = randomBytes(32).toString("base64url");
  const record: TokenRecord = {
    id,
    label,
    subject,
    scopes: scopes as Scope[],
    workspace: path.resolve(input.workspace),
    createdAt: now.toISOString(),
    expiresAt: input.expiresInMs === undefined ? null : new Date(now.getTime() + input.expiresInMs).toISOString(),
    revokedAt: null,
    secretHash: hashSecret(secret),
    limits: resolveLimits(input.limits),
  };

  return store.put(record).then(() => ({ token: TOKEN_PREFIX + id + "_" + secret, record }));
}

export async function revokeToken(store: TokenStore, id: string, now: Date = new Date()): Promise<TokenRecord> {
  const record = await store.get(id);
  if (!record) throw new Error("No token with id " + id + ".");
  if (record.revokedAt) return record;
  const revoked: TokenRecord = { ...record, revokedAt: now.toISOString() };
  await store.put(revoked);
  return revoked;
}

export type TokenFailureReason =
  | "malformed"
  | "unknown"
  | "revoked"
  | "expired"
  | "mismatch"
  | "workspace-missing";

export type AuthenticationResult =
  | { ok: true; record: TokenRecord }
  | { ok: false; reason: TokenFailureReason };

/** Split a presented token without touching the store. */
export function parseToken(presented: string): { id: string; secret: string } | null {
  if (!presented.startsWith(TOKEN_PREFIX)) return null;
  const rest = presented.slice(TOKEN_PREFIX.length);
  const separator = rest.indexOf("_");
  if (separator <= 0) return null;
  const id = rest.slice(0, separator);
  const secret = rest.slice(separator + 1);
  if (!/^[a-f0-9]{8,64}$/.test(id) || secret.length < 16) return null;
  return { id, secret };
}

/**
 * Authenticate a presented bearer token.
 *
 * Every failure returns the same shape and is classified afterwards, so a
 * caller cannot use the difference between "unknown id" and "wrong secret" to
 * enumerate tokens; the HTTP layer reports one message for all of them.
 */
export async function authenticateToken(
  store: TokenStore,
  presented: string,
  now: Date = new Date(),
): Promise<AuthenticationResult> {
  const parsed = parseToken(presented);
  if (!parsed) return { ok: false, reason: "malformed" };
  const record = await store.get(parsed.id);
  if (!record) return { ok: false, reason: "unknown" };
  if (record.revokedAt) return { ok: false, reason: "revoked" };
  if (record.expiresAt && Date.parse(record.expiresAt) <= now.getTime()) {
    return { ok: false, reason: "expired" };
  }
  if (!digestsEqual(record.secretHash, hashSecret(parsed.secret))) {
    return { ok: false, reason: "mismatch" };
  }
  return { ok: true, record };
}

/** Public view of a record: never includes the secret hash. */
export function describeToken(record: TokenRecord): Omit<TokenRecord, "secretHash"> {
  const { secretHash: _ignored, ...rest } = record;
  void _ignored;
  return rest;
}
