import type { AgentScadErrorShape, EvidenceEntry } from "@/lib/core/contracts";

/**
 * Watch mode: one watched source, one output directory, one event stream.
 *
 * A generation is a single accepted source state. The session never lets an
 * older generation publish over a newer one, and a failed generation never
 * removes the last valid geometry.
 */

export interface WatchParameter {
  name: string;
  value: unknown;
  type?: string;
  description?: string;
  options?: unknown[];
}

export interface WatchArtifactSet {
  generation: number;
  sourceSha256: string;
  stlPath: string;
  pngPath: string | null;
  triangles: number;
  previewRenderer?: "openscad" | "mesh-projection";
}

export interface WatchBuildRequest {
  generation: number;
  sourcePath: string;
  sourceSha256: string;
  outputDirectory: string;
  basename: string;
  preview: boolean;
  signal: AbortSignal;
  env?: Record<string, string | undefined>;
}

export interface WatchBuildSuccess {
  stlPath: string;
  pngPath: string | null;
  triangles: number;
  warnings: string[];
  diagnostics: string[];
  parameters: WatchParameter[];
  evidence: EvidenceEntry[];
  previewRenderer?: "openscad" | "mesh-projection";
}

/** Injected so the session logic can be tested without a renderer. */
export type WatchRenderer = (request: WatchBuildRequest) => Promise<WatchBuildSuccess>;

export type WatchEventType =
  | "ready"
  | "change"
  | "build-start"
  | "build-success"
  | "build-error"
  | "superseded"
  | "source-missing"
  | "closed";

export interface WatchEvent {
  type: WatchEventType;
  sessionId: string;
  generation: number;
  timestamp: string;
  message: string;
  changedFiles?: string[];
  state: WatchState;
  error?: AgentScadErrorShape;
}

export type WatchStatus = "idle" | "building" | "ready" | "error" | "closed";

export interface WatchState {
  sessionId: string;
  jobId: string | null;
  sourcePath: string;
  outputDirectory: string;
  status: WatchStatus;
  generation: number;
  sourceSha256: string | null;
  dependencies: string[];
  parameters: WatchParameter[];
  evidence: EvidenceEntry[];
  warnings: string[];
  diagnostics: string[];
  /** The newest generation whose geometry is published and valid. */
  lastValid: WatchArtifactSet | null;
  lastError: AgentScadErrorShape | null;
  builds: number;
  superseded: number;
  startedAt: string;
  updatedAt: string;
}
