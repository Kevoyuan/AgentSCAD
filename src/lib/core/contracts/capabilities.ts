import type { AGENTSCAD_SCHEMA_VERSION } from "./schema-version";

export type CapabilityGroup =
  | "runtime"
  | "direct"
  | "assembly"
  | "agent"
  | "version"
  | "knowledge"
  | "outcome"
  | "drawing"
  | "watch";

export interface CapabilityInterfaces {
  sdk: boolean;
  cli: boolean;
  mcp: boolean;
  http: boolean;
}

export interface CapabilityDescriptor {
  name: string;
  group: CapabilityGroup;
  summary: string;
  /** The operation exists in the core services. */
  implemented: boolean;
  /** Implemented and every runtime requirement is satisfied right now. */
  available: boolean;
  requiresLLM: boolean;
  modelWhen?: string;
  requiresDatabase: boolean;
  requiresNetwork: boolean;
  inputSchema?: Record<string, unknown>;
  unavailableReason?: string;
  limitations?: string[];
  interfaces: CapabilityInterfaces;
}

export interface Availability {
  available: boolean;
  reason?: string;
}

export interface NativeOpenScadAvailability extends Availability {
  version?: string;
  path?: string;
}

export interface KnowledgeAvailability extends Availability {
  /** Absolute knowledge root that was probed. */
  path: string;
  /** "engine" for the installation root, "env" for AGENTSCAD_KNOWLEDGE_ROOT. */
  source: "engine" | "env";
}

export interface ProviderAvailability extends Availability {
  configured: number;
  /** null means "not classified": the probe never calls a model to find out. */
  visionCapable: number | null;
}

/** What the installed runtime can actually do. Never contains credentials. */
export interface RuntimeAvailability {
  /** Backend the renderer will select with the current environment. */
  selectedBackend: "native" | "wasm" | "daemon";
  nativeOpenSCAD: NativeOpenScadAvailability;
  wasm: Availability;
  daemon: Availability;
  pythonMeshValidator: Availability;
  imagePreview: Availability;
  /** Opt-in native HLR import probe. Omitted when unprobed. */
  drawingProjection?: Availability;
  /** The engine's read-only corpus: skills/manifest.json and cad_knowledge/. */
  knowledge: KnowledgeAvailability;
  database: Availability;
  providers: ProviderAvailability;
  /** null means "not probed"; the probe never makes a network request. */
  network: { available: boolean | null; reason?: string };
}

export interface CapabilitiesReport {
  schemaVersion: typeof AGENTSCAD_SCHEMA_VERSION;
  generatedAt: string;
  runtime: RuntimeAvailability;
  tools: CapabilityDescriptor[];
}
