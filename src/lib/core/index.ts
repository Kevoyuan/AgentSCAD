export * from "./contracts";
export { runOperation, stageForOperation, type RunOperationOptions } from "./run-operation";
export type { OperationHandler, OperationOutcome } from "./handler";
export { getHandler, IMPLEMENTED_OPERATIONS } from "./registry";
export {
  buildCapabilityReport,
  describeOperation,
  openscadAvailable,
  type CapabilityReportOptions,
} from "./capability-report";
export { probeRuntime, probeMeshValidator, openScadCommand } from "./runtime/probe";
export {
  ensureDirectory,
  isInside,
  resolveWorkspace,
  resolveWorkspacePath,
  workspaceRelative,
} from "./workspace/paths";
export { analyzeStlBuffer, type MeshAnalysis, type ShellSummary } from "./direct/mesh-data";
