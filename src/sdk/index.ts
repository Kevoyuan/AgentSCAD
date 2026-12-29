import {
  exitCodeForResponse,
  type AgentScadError,
  type AgentScadResponse,
  type CapabilitiesReport,
  type ExitCode,
  type ModelEvalResult,
  type ModelEvidenceResult,
  type ModelRollbackResult,
  type OperationInput,
  type OperationName,
} from "@/lib/core/contracts";
import type {
  DrawingGenerateResult,
  DrawingGenerationSpec,
  DrawingGenerationSpecV1,
  DrawingGenerationSpecV2,
} from "@/lib/core/contracts/drawing-generate";
import { runOperation, type RunOperationOptions } from "@/lib/core/run-operation";
// Result types are imported as types only: the SDK must not pull the assembly
// checkers, the knowledge corpus or the renderer into its import graph.
import type {
  CompileResult,
  DrawingDiffResult,
  DrawingExtrudeResult,
  DrawingInspectResult,
  DrawingInterpretResult,
  ExportResult,
  ExtractParametersResult,
  InspectResult,
  PreviewResult,
  RebuildResult,
  RenderResult,
  UpdateParametersResult,
  ValidateResult,
} from "@/lib/core/direct";
import type {
  AssemblyClearanceResult,
  AssemblyCollisionResult,
  AssemblyInspectResult,
  AssemblyMotionResult,
  AssemblyRemovalResult,
  AssemblyToolAccessResult,
  AssemblyVerifyResult,
  VerifiedAssemblyBundle,
} from "@/lib/core/assembly";
import type {
  CaseApplyResult,
  CaseGetResult,
  CaseSearchResult,
  CaseToSkillResult,
  MemoryExportResult,
  MemoryImportResult,
  MemoryListResult,
  SkillGetResult,
  SkillListResult,
} from "@/lib/core/knowledge";
import type {
  DoctorResult,
  ToolSchemaResult,
  ToolsListResult,
  VersionResult,
} from "@/lib/core/runtime/operations";
import type {
  EvidenceExportResult,
  EvidenceGetResult,
  JobArtifactsResult,
  JobCancelResult,
  JobCreateResult,
  JobEditResult,
  JobEventsResult,
  JobGetResult,
  JobListResult,
  JobLogsResult,
  JobProcessResult,
  OutcomeResult,
  VersionCompareResult,
  VersionGetResult,
  VersionListResult,
  VersionRestoreResult,
} from "@/lib/core/jobs";
import type { WatchStartResult, WatchSyncResult } from "@/lib/core/watch";
import type {
  JobClarifyResult,
  JobRepairResult,
  JobVisualRepairResult,
} from "@/lib/core/jobs/agent";

/**
 * AgentSCAD SDK.
 *
 * Every method runs the same core operation as the CLI, the MCP server and the
 * HTTP routes, and returns the same envelope. Only operations with a real
 * implementation have a method here; `run` dispatches any operation name and
 * reports NOT_IMPLEMENTED for the ones that do not exist yet.
 *
 * The SDK has no dependency on React, Next.js request objects, a database or a
 * model provider.
 */

export type AgentSCADOptions = RunOperationOptions;

export interface CallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  dryRun?: boolean;
}

export interface AgentSCAD {
  /** Dispatch any operation by name. */
  run<T = unknown>(
    operation: OperationName | string,
    input?: unknown,
    options?: CallOptions,
  ): Promise<AgentScadResponse<T>>;

  // Runtime
  capabilities(options?: CallOptions): Promise<AgentScadResponse<CapabilitiesReport>>;
  doctor(options?: CallOptions): Promise<AgentScadResponse<DoctorResult>>;
  version(options?: CallOptions): Promise<AgentScadResponse<VersionResult>>;
  listTools(
    input?: OperationInput<"tools.list">,
    options?: CallOptions,
  ): Promise<AgentScadResponse<ToolsListResult>>;
  getToolSchema(
    operation: string,
    options?: CallOptions,
  ): Promise<AgentScadResponse<ToolSchemaResult>>;

  // Direct CAD
  compile(input: OperationInput<"compile">, options?: CallOptions): Promise<AgentScadResponse<CompileResult>>;
  render(input: OperationInput<"render">, options?: CallOptions): Promise<AgentScadResponse<RenderResult>>;
  inspect(input: OperationInput<"inspect">, options?: CallOptions): Promise<AgentScadResponse<InspectResult>>;
  validate(input: OperationInput<"validate">, options?: CallOptions): Promise<AgentScadResponse<ValidateResult>>;
  preview(input: OperationInput<"preview">, options?: CallOptions): Promise<AgentScadResponse<PreviewResult>>;
  extractParameters(
    input: OperationInput<"parameters.extract">,
    options?: CallOptions,
  ): Promise<AgentScadResponse<ExtractParametersResult>>;
  updateParameters(
    input: OperationInput<"parameters.update">,
    options?: CallOptions,
  ): Promise<AgentScadResponse<UpdateParametersResult>>;
  rebuild(input: OperationInput<"rebuild">, options?: CallOptions): Promise<AgentScadResponse<RebuildResult>>;
  evalModel(input: OperationInput<"model.eval">, options?: CallOptions): Promise<AgentScadResponse<ModelEvalResult>>;
  getModelEvidence(input?: OperationInput<"model.evidence">, options?: CallOptions): Promise<AgentScadResponse<ModelEvidenceResult>>;
  rollbackModel(input: OperationInput<"model.rollback">, options?: CallOptions): Promise<AgentScadResponse<ModelRollbackResult>>;
  exportArtifacts(input: OperationInput<"export">, options?: CallOptions): Promise<AgentScadResponse<ExportResult>>;

  // Assembly: deterministic checkers over supplied STL meshes
  inspectAssembly(
    input: OperationInput<"assembly.inspect">,
    options?: CallOptions,
  ): Promise<AgentScadResponse<AssemblyInspectResult>>;
  verifyAssembly(
    input: OperationInput<"assembly.verify">,
    options?: CallOptions,
  ): Promise<AgentScadResponse<AssemblyVerifyResult>>;
  verifyAssemblyBundle(
    input: OperationInput<"assembly.verifyBundle">,
    options?: CallOptions,
  ): Promise<AgentScadResponse<VerifiedAssemblyBundle>>;
  checkCollision(
    input: OperationInput<"assembly.collision">,
    options?: CallOptions,
  ): Promise<AgentScadResponse<AssemblyCollisionResult>>;
  checkClearance(
    input: OperationInput<"assembly.clearance">,
    options?: CallOptions,
  ): Promise<AgentScadResponse<AssemblyClearanceResult>>;
  checkMotion(
    input: OperationInput<"assembly.motion">,
    options?: CallOptions,
  ): Promise<AgentScadResponse<AssemblyMotionResult>>;
  checkRemoval(
    input: OperationInput<"assembly.removal">,
    options?: CallOptions,
  ): Promise<AgentScadResponse<AssemblyRemovalResult>>;
  checkToolAccess(
    input: OperationInput<"assembly.toolAccess">,
    options?: CallOptions,
  ): Promise<AgentScadResponse<AssemblyToolAccessResult>>;

  buildDrawing(input: OperationInput<"drawing.build">, options?: CallOptions): Promise<AgentScadResponse<Record<string, unknown>>>;
  generateDrawing(input: OperationInput<"drawing.generate">, options?: CallOptions): Promise<AgentScadResponse<DrawingGenerateResult>>;
  compareDrawingRevisions(input: OperationInput<"drawing.compareRevisions">, options?: CallOptions): Promise<AgentScadResponse<Record<string, unknown>>>;
  inspectStep(input: OperationInput<"step.inspect">, options?: CallOptions): Promise<AgentScadResponse<Record<string, unknown>>>;
  compareStep(input: OperationInput<"step.compare">, options?: CallOptions): Promise<AgentScadResponse<Record<string, unknown>>>;
  verifyStep(input: OperationInput<"step.verify">, options?: CallOptions): Promise<AgentScadResponse<Record<string, unknown>>>;
  verifyAndAcceptStep(input: OperationInput<"step.verifyAccept">, options?: CallOptions): Promise<AgentScadResponse<Record<string, unknown>>>;
  editStep(input: OperationInput<"step.edit">, options?: CallOptions): Promise<AgentScadResponse<Record<string, unknown>>>;
  // Drawing input
  diffDrawing(
    input: OperationInput<"drawing.diff">,
    options?: CallOptions,
  ): Promise<AgentScadResponse<DrawingDiffResult>>;
  inspectDrawing(
    input: OperationInput<"drawing.inspect">,
    options?: CallOptions,
  ): Promise<AgentScadResponse<DrawingInspectResult>>;
  interpretDrawing(
    input: OperationInput<"drawing.interpret">,
    options?: CallOptions,
  ): Promise<AgentScadResponse<DrawingInterpretResult>>;
  extrudeDrawing(
    input: OperationInput<"drawing.extrude">,
    options?: CallOptions,
  ): Promise<AgentScadResponse<DrawingExtrudeResult>>;

  // Knowledge: read-only access to the engine corpus
  listSkills(options?: CallOptions): Promise<AgentScadResponse<SkillListResult>>;
  getSkill(input: OperationInput<"skill.get">, options?: CallOptions): Promise<AgentScadResponse<SkillGetResult>>;
  searchCases(
    input: OperationInput<"case.search">,
    options?: CallOptions,
  ): Promise<AgentScadResponse<CaseSearchResult>>;
  getCase(input: OperationInput<"case.get">, options?: CallOptions): Promise<AgentScadResponse<CaseGetResult>>;
  applyCase(input: OperationInput<"case.apply">, options?: CallOptions): Promise<AgentScadResponse<CaseApplyResult>>;
  caseToSkill(input: OperationInput<"case.toSkill">, options?: CallOptions): Promise<AgentScadResponse<CaseToSkillResult>>;

  // Design memory: workspace-local, versioned JSON, browser-importable
  listMemory(options?: CallOptions): Promise<AgentScadResponse<MemoryListResult>>;
  exportMemory(input?: OperationInput<"memory.export">, options?: CallOptions): Promise<AgentScadResponse<MemoryExportResult>>;
  importMemory(input: OperationInput<"memory.import">, options?: CallOptions): Promise<AgentScadResponse<MemoryImportResult>>;

  // Managed jobs: database-backed, and a model provider for process and edit
  createJob(input: OperationInput<"job.create">, options?: CallOptions): Promise<AgentScadResponse<JobCreateResult>>;
  processJob(input: OperationInput<"job.process">, options?: CallOptions): Promise<AgentScadResponse<JobProcessResult>>;
  getJob(input: OperationInput<"job.get">, options?: CallOptions): Promise<AgentScadResponse<JobGetResult>>;
  listJobs(input?: OperationInput<"job.list">, options?: CallOptions): Promise<AgentScadResponse<JobListResult>>;
  cancelJob(input: OperationInput<"job.cancel">, options?: CallOptions): Promise<AgentScadResponse<JobCancelResult>>;
  editJob(input: OperationInput<"job.edit">, options?: CallOptions): Promise<AgentScadResponse<JobEditResult>>;
  getJobLogs(input: OperationInput<"job.logs">, options?: CallOptions): Promise<AgentScadResponse<JobLogsResult>>;
  getJobArtifacts(input: OperationInput<"job.artifacts">, options?: CallOptions): Promise<AgentScadResponse<JobArtifactsResult>>;
  getJobEvents(input: OperationInput<"job.events">, options?: CallOptions): Promise<AgentScadResponse<JobEventsResult>>;
  clarifyJob(input: OperationInput<"job.clarify">, options?: CallOptions): Promise<AgentScadResponse<JobClarifyResult>>;
  repairJob(input: OperationInput<"job.repair">, options?: CallOptions): Promise<AgentScadResponse<JobRepairResult>>;
  visualRepairJob(input: OperationInput<"job.visualRepair">, options?: CallOptions): Promise<AgentScadResponse<JobVisualRepairResult>>;

  // Version management
  listVersions(input: OperationInput<"version.list">, options?: CallOptions): Promise<AgentScadResponse<VersionListResult>>;
  getVersion(input: OperationInput<"version.get">, options?: CallOptions): Promise<AgentScadResponse<VersionGetResult>>;
  compareVersions(input: OperationInput<"version.compare">, options?: CallOptions): Promise<AgentScadResponse<VersionCompareResult>>;
  restoreVersion(input: OperationInput<"version.restore">, options?: CallOptions): Promise<AgentScadResponse<VersionRestoreResult>>;

  // Watch mode and bidirectional editing (local only)
  startWatch(input: OperationInput<"watch.start">, options?: CallOptions): Promise<AgentScadResponse<WatchStartResult>>;
  syncWatch(input: OperationInput<"watch.sync">, options?: CallOptions): Promise<AgentScadResponse<WatchSyncResult>>;

  // Outcome and evidence
  acceptJob(input: OperationInput<"outcome.accept">, options?: CallOptions): Promise<AgentScadResponse<OutcomeResult>>;
  rejectJob(input: OperationInput<"outcome.reject">, options?: CallOptions): Promise<AgentScadResponse<OutcomeResult>>;
  getEvidence(input: OperationInput<"evidence.get">, options?: CallOptions): Promise<AgentScadResponse<EvidenceGetResult>>;
  exportEvidence(input: OperationInput<"evidence.export">, options?: CallOptions): Promise<AgentScadResponse<EvidenceExportResult>>;
}

/**
 * Return the result of a response that executed, or throw the structured error.
 *
 * A measurement verdict is not an exception: a completed validation that
 * measured FAIL still returns its result. Use {@link exitCode} for verdicts.
 */
export function unwrap<T>(response: AgentScadResponse<T>): T {
  if (response.errors.length > 0 || response.status === "FAILED") {
    const first = response.errors[0];
    const error = new Error(
      (first ? first.code + ": " + first.message : "Operation failed with status " + response.status),
    ) as Error & { structured?: unknown; response?: AgentScadResponse<T> };
    error.structured = first;
    error.response = response;
    throw error;
  }
  return response.result as T;
}

/** Process exit code for a response, using the documented 0-10 policy. */
export function exitCode(
  response: AgentScadResponse<unknown>,
  options: { strict?: boolean } = {},
): ExitCode {
  return exitCodeForResponse(response, options);
}

export function createAgentSCAD(options: AgentSCADOptions = {}): AgentSCAD {
  const call = <T>(
    operation: string,
    input: unknown = {},
    callOptions: CallOptions = {},
  ): Promise<AgentScadResponse<T>> => runOperation<T>(operation, input, { ...options, ...callOptions });

  return {
    run: (operation, input, callOptions) => call(operation, input, callOptions),

    capabilities: (callOptions) => call<CapabilitiesReport>("capabilities", {}, callOptions),
    doctor: (callOptions) => call<DoctorResult>("doctor", {}, callOptions),
    version: (callOptions) => call<VersionResult>("version", {}, callOptions),
    listTools: (input, callOptions) => call<ToolsListResult>("tools.list", input ?? {}, callOptions),
    getToolSchema: (operation, callOptions) => call<ToolSchemaResult>("tools.schema", { operation }, callOptions),

    compile: (input, callOptions) => call<CompileResult>("compile", input, callOptions),
    render: (input, callOptions) => call<RenderResult>("render", input, callOptions),
    inspect: (input, callOptions) => call<InspectResult>("inspect", input, callOptions),
    validate: (input, callOptions) => call<ValidateResult>("validate", input, callOptions),
    preview: (input, callOptions) => call<PreviewResult>("preview", input, callOptions),
    extractParameters: (input, callOptions) => call<ExtractParametersResult>("parameters.extract", input, callOptions),
    updateParameters: (input, callOptions) => call<UpdateParametersResult>("parameters.update", input, callOptions),
    rebuild: (input, callOptions) => call<RebuildResult>("rebuild", input, callOptions),
    evalModel: (input, callOptions) => call<ModelEvalResult>("model.eval", input, callOptions),
    getModelEvidence: (input, callOptions) => call<ModelEvidenceResult>("model.evidence", input ?? {}, callOptions),
    rollbackModel: (input, callOptions) => call<ModelRollbackResult>("model.rollback", input, callOptions),
    exportArtifacts: (input, callOptions) => call<ExportResult>("export", input, callOptions),

    inspectAssembly: (input, callOptions) => call<AssemblyInspectResult>("assembly.inspect", input, callOptions),
    verifyAssembly: (input, callOptions) => call<AssemblyVerifyResult>("assembly.verify", input, callOptions),
    verifyAssemblyBundle: (input, callOptions) => call<VerifiedAssemblyBundle>("assembly.verifyBundle", input, callOptions),
    checkCollision: (input, callOptions) => call<AssemblyCollisionResult>("assembly.collision", input, callOptions),
    checkClearance: (input, callOptions) => call<AssemblyClearanceResult>("assembly.clearance", input, callOptions),
    checkMotion: (input, callOptions) => call<AssemblyMotionResult>("assembly.motion", input, callOptions),
    checkRemoval: (input, callOptions) => call<AssemblyRemovalResult>("assembly.removal", input, callOptions),
    checkToolAccess: (input, callOptions) => call<AssemblyToolAccessResult>("assembly.toolAccess", input, callOptions),

    buildDrawing: (input, callOptions) => call<Record<string, unknown>>("drawing.build", input, callOptions),
    generateDrawing: (input, callOptions) => call<DrawingGenerateResult>("drawing.generate", input, callOptions),
    compareDrawingRevisions: (input, callOptions) => call<Record<string, unknown>>("drawing.compareRevisions", input, callOptions),
    inspectStep: (input, callOptions) => call<Record<string, unknown>>("step.inspect", input, callOptions),
    compareStep: (input, callOptions) => call<Record<string, unknown>>("step.compare", input, callOptions),
    verifyStep: (input, callOptions) => call<Record<string, unknown>>("step.verify", input, callOptions),
    verifyAndAcceptStep: (input, callOptions) => call<Record<string, unknown>>("step.verifyAccept", input, callOptions),
    editStep: (input, callOptions) => call<Record<string, unknown>>("step.edit", input, callOptions),
    diffDrawing: (input, callOptions) => call<DrawingDiffResult>("drawing.diff", input, callOptions),
    inspectDrawing: (input, callOptions) => call<DrawingInspectResult>("drawing.inspect", input, callOptions),
    interpretDrawing: (input, callOptions) => call<DrawingInterpretResult>("drawing.interpret", input, callOptions),
    extrudeDrawing: (input, callOptions) => call<DrawingExtrudeResult>("drawing.extrude", input, callOptions),

    listSkills: (callOptions) => call<SkillListResult>("skill.list", {}, callOptions),
    getSkill: (input, callOptions) => call<SkillGetResult>("skill.get", input, callOptions),
    searchCases: (input, callOptions) => call<CaseSearchResult>("case.search", input, callOptions),
    getCase: (input, callOptions) => call<CaseGetResult>("case.get", input, callOptions),
    applyCase: (input, callOptions) => call<CaseApplyResult>("case.apply", input, callOptions),
    caseToSkill: (input, callOptions) => call<CaseToSkillResult>("case.toSkill", input, callOptions),

    listMemory: (callOptions) => call<MemoryListResult>("memory.list", {}, callOptions),
    exportMemory: (input, callOptions) => call<MemoryExportResult>("memory.export", input ?? {}, callOptions),
    importMemory: (input, callOptions) => call<MemoryImportResult>("memory.import", input, callOptions),

    createJob: (input, callOptions) => call<JobCreateResult>("job.create", input, callOptions),
    processJob: (input, callOptions) => call<JobProcessResult>("job.process", input, callOptions),
    getJob: (input, callOptions) => call<JobGetResult>("job.get", input, callOptions),
    listJobs: (input, callOptions) => call<JobListResult>("job.list", input ?? {}, callOptions),
    cancelJob: (input, callOptions) => call<JobCancelResult>("job.cancel", input, callOptions),
    editJob: (input, callOptions) => call<JobEditResult>("job.edit", input, callOptions),
    getJobLogs: (input, callOptions) => call<JobLogsResult>("job.logs", input, callOptions),
    getJobArtifacts: (input, callOptions) => call<JobArtifactsResult>("job.artifacts", input, callOptions),
    getJobEvents: (input, callOptions) => call<JobEventsResult>("job.events", input, callOptions),
    clarifyJob: (input, callOptions) => call<JobClarifyResult>("job.clarify", input, callOptions),
    repairJob: (input, callOptions) => call<JobRepairResult>("job.repair", input, callOptions),
    visualRepairJob: (input, callOptions) => call<JobVisualRepairResult>("job.visualRepair", input, callOptions),

    listVersions: (input, callOptions) => call<VersionListResult>("version.list", input, callOptions),
    getVersion: (input, callOptions) => call<VersionGetResult>("version.get", input, callOptions),
    compareVersions: (input, callOptions) => call<VersionCompareResult>("version.compare", input, callOptions),
    restoreVersion: (input, callOptions) => call<VersionRestoreResult>("version.restore", input, callOptions),

    startWatch: (input, callOptions) => call<WatchStartResult>("watch.start", input, callOptions),
    syncWatch: (input, callOptions) => call<WatchSyncResult>("watch.sync", input, callOptions),

    acceptJob: (input, callOptions) => call<OutcomeResult>("outcome.accept", input, callOptions),
    rejectJob: (input, callOptions) => call<OutcomeResult>("outcome.reject", input, callOptions),
    getEvidence: (input, callOptions) => call<EvidenceGetResult>("evidence.get", input, callOptions),
    exportEvidence: (input, callOptions) => call<EvidenceExportResult>("evidence.export", input, callOptions),
  };
}

export type { AgentScadError, AgentScadResponse, CapabilitiesReport, OperationName };
export type {
  AssemblyClearanceResult,
  AssemblyCollisionResult,
  AssemblyInspectResult,
  AssemblyMotionResult,
  AssemblyRemovalResult,
  AssemblyToolAccessResult,
  AssemblyVerifyResult,
  CaseApplyResult,
  CaseGetResult,
  CaseSearchResult,
  CaseToSkillResult,
  CompileResult,
  DrawingDiffResult,
  DrawingExtrudeResult,
  DrawingGenerateResult,
  DrawingGenerationSpec,
  DrawingGenerationSpecV1,
  DrawingGenerationSpecV2,
  DrawingInspectResult,
  DrawingInterpretResult,
  ExportResult,
  ExtractParametersResult,
  InspectResult,
  MemoryExportResult,
  MemoryImportResult,
  MemoryListResult,
  ModelEvalResult,
  ModelEvidenceResult,
  ModelRollbackResult,
  PreviewResult,
  RebuildResult,
  RenderResult,
  SkillGetResult,
  SkillListResult,
  UpdateParametersResult,
  ValidateResult,
  VerifiedAssemblyBundle,
};
export { exitCodeForResponse };


// Optional process-scoped warm STEP runtime; no CAD dependency imported here.
export async function disposeWarmStepRuntime(): Promise<void> {
  const {disposeCadWorkspaceRuntime} = await import("@/lib/core/direct/cad-workspace-runtime");
  await disposeCadWorkspaceRuntime();
}
