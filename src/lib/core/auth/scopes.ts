import type { OperationName } from "../contracts";

/**
 * Permission scopes for the remote surfaces (Phase 8).
 *
 * A remote token is a scoped credential: it names the operations it may call
 * and the single workspace it may touch. Scopes are additive, and an operation
 * that needs two scopes needs both.
 *
 * `API_SECRET` is deliberately not part of this model: it is an administrator
 * bearer token for the web application and must never be handed to an external
 * agent.
 */

export const SCOPES = [
  "cad:read",
  "cad:render",
  "cad:validate",
  "cad:write",
  "cad:repair",
  "cad:export",
  "jobs:read",
  "jobs:write",
  "skills:read",
  "skills:write",
] as const;

export type Scope = (typeof SCOPES)[number];

export function isScope(value: unknown): value is Scope {
  return typeof value === "string" && (SCOPES as readonly string[]).includes(value);
}

/**
 * Scopes an operation requires. An empty list means the operation is pure
 * discovery (runtime probes and schemas) and needs an authenticated token but
 * no capability scope.
 */
export const OPERATION_SCOPES: Record<OperationName, readonly Scope[]> = {
  "capabilities": [],
  "doctor": [],
  "version": [],
  "tools.list": [],
  "tools.schema": [],

  "compile": ["cad:render"],
  "render": ["cad:render"],
  "inspect": ["cad:read"],
  "validate": ["cad:validate"],
  "preview": ["cad:read"],
  "parameters.extract": ["cad:read"],
  "parameters.update": ["cad:write"],
  "rebuild": ["cad:render", "cad:write"],
  "model.eval": ["cad:render", "cad:validate", "cad:write"],
  "model.evidence": ["cad:read"],
  "model.rollback": ["cad:write"],
  "export": ["cad:export"],

  "assembly.inspect": ["cad:read"],
  "assembly.verify": ["cad:validate"],
  "assembly.verifyBundle": ["cad:validate"],
  "assembly.collision": ["cad:validate"],
  "assembly.clearance": ["cad:validate"],
  "assembly.motion": ["cad:validate"],
  "assembly.removal": ["cad:validate"],
  "assembly.toolAccess": ["cad:validate"],

  "drawing.build": ["cad:render","cad:write"],
  "step.inspect": ["cad:read"],
  "step.compare": ["cad:read"],
  "step.verify": ["cad:validate"],
  "step.verifyAccept": ["cad:validate", "cad:write"],
  "step.edit": ["cad:write"],
  "drawing.inspect": ["cad:read"],
  "drawing.interpret": ["cad:read"],
  "drawing.extrude": ["cad:render"],
  "drawing.diff": ["cad:read"],
  "drawing.generate": ["cad:read", "cad:write"],
  "drawing.compareRevisions": ["cad:read"],

  "job.create": ["jobs:write"],
  "job.process": ["jobs:write"],
  "job.get": ["jobs:read"],
  "job.list": ["jobs:read"],
  "job.cancel": ["jobs:write"],
  "job.clarify": ["jobs:write"],
  "job.edit": ["jobs:write"],
  "job.repair": ["jobs:write", "cad:repair"],
  "job.visualRepair": ["jobs:write", "cad:repair"],
  "job.logs": ["jobs:read"],
  "job.artifacts": ["jobs:read"],
  "job.events": ["jobs:read"],

  "version.list": ["jobs:read"],
  "version.get": ["jobs:read"],
  "version.compare": ["jobs:read"],
  "version.restore": ["jobs:write"],

  "skill.list": ["skills:read"],
  "skill.get": ["skills:read"],
  "case.search": ["skills:read"],
  "case.get": ["skills:read"],
  "case.apply": ["skills:read"],
  "case.toSkill": ["skills:write"],
  "memory.list": ["skills:read"],
  "memory.export": ["skills:read"],
  "memory.import": ["skills:write"],

  "outcome.accept": ["jobs:write"],
  "outcome.reject": ["jobs:write"],
  "evidence.get": ["jobs:read"],
  "evidence.export": ["jobs:read", "cad:export"],

  // Watch mode is local-only (its contract declares mcp: false); the scopes
  // exist so the table stays total, not because a remote caller can reach it.
  "watch.start": ["cad:write"],
  "watch.sync": ["cad:write"],
};

export function scopesForOperation(name: OperationName): readonly Scope[] {
  return OPERATION_SCOPES[name] ?? [];
}

export function missingScopes(granted: readonly string[], name: OperationName): Scope[] {
  return scopesForOperation(name).filter((scope) => !granted.includes(scope));
}

export function operationAllowed(granted: readonly string[], name: OperationName): boolean {
  return missingScopes(granted, name).length === 0;
}

export function operationsForScopes(granted: readonly string[]): OperationName[] {
  return (Object.keys(OPERATION_SCOPES) as OperationName[]).filter((name) =>
    operationAllowed(granted, name),
  );
}
