export { analyzeStlBuffer, type MeshAnalysis, type ShellSummary } from "./mesh-data";
export { compileHandler, rebuildHandler, renderHandler, defaultBasename } from "./render";
export { inspectHandler } from "./inspect";
export { validateHandler } from "./validate";
export { previewHandler } from "./preview";
export { extractParametersHandler, updateParametersHandler } from "./parameters";
export { exportHandler } from "./export";
export { modelEvalHandler, modelEvidenceHandler, modelRollbackHandler } from "./model-eval";
export { drawingInterpretHandler, type DrawingInterpretResult } from "./interpret";
export { drawingGenerateHandler } from "./drawing-generate";
export { drawingDiffHandler, drawingExtrudeHandler, drawingInspectHandler, detectDrawingKind } from "./drawing";

// Result types, for callers that name what an operation returns.
export type { CompileResult, RebuildResult, RenderResult } from "./render";
export type { InspectResult } from "./inspect";
export type { ValidateResult } from "./validate";
export type { PreviewResult } from "./preview";
export type { ExtractParametersResult, UpdateParametersResult } from "./parameters";
export type { ExportFormatResult, ExportResult } from "./export";
export type { DrawingDiffResult, DrawingExtrudeResult, DrawingInspectResult } from "./drawing";
