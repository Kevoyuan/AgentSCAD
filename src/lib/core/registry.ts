import type { OperationName } from "./contracts";
import type { OperationHandler } from "./handler";
import {
  compileHandler,
  drawingDiffHandler,
  drawingGenerateHandler,
  drawingExtrudeHandler,
  drawingInspectHandler,
  drawingInterpretHandler,
  exportHandler,
  extractParametersHandler,
  inspectHandler,
  modelEvalHandler,
  modelEvidenceHandler,
  modelRollbackHandler,
  previewHandler,
  rebuildHandler,
  renderHandler,
  updateParametersHandler,
  validateHandler,
} from "./direct";

/**
 * The single handler table. An operation that is not listed here has no
 * implementation, and capability discovery reports it as unimplemented instead
 * of advertising it.
 *
 * Direct operations are static imports on purpose: they must never pull in a
 * database client, a model provider or a network client. Everything else is
 * loaded through a dynamic import, which also keeps the probe out of the import
 * path of a plain render.
 */
function localImport(name: "step.inspect" | "step.edit" | "drawing.build"): OperationHandler {
  return async (input, ctx) => (await import("./direct/cad-import")).localImport(name, input, ctx);
}

const DIRECT_HANDLERS: Partial<Record<OperationName, OperationHandler>> = {
  "compile": compileHandler,
  "render": renderHandler,
  "inspect": inspectHandler,
  "validate": validateHandler,
  "preview": previewHandler,
  "parameters.extract": extractParametersHandler,
  "parameters.update": updateParametersHandler,
  "rebuild": rebuildHandler,
  "model.eval": modelEvalHandler,
  "model.evidence": modelEvidenceHandler,
  "model.rollback": modelRollbackHandler,
  "export": exportHandler,
  "drawing.interpret": drawingInterpretHandler,
  "step.inspect": localImport("step.inspect"),
  "step.compare": async (input, ctx) => (await import("./direct/step-verify")).stepCompareHandler(input as never, ctx),
  "step.verify": async (input, ctx) => (await import("./direct/step-verify")).stepVerifyHandler(input as never, ctx),
  "step.verifyAccept": async (input, ctx) => (await import("./direct/step-accept")).stepVerifyAcceptHandler(input as never, ctx),
  "step.edit": localImport("step.edit"),
  "drawing.build": localImport("drawing.build"),
  "drawing.inspect": drawingInspectHandler,
  "drawing.diff": drawingDiffHandler,
  "drawing.generate": drawingGenerateHandler,
  "drawing.compareRevisions": async (input, ctx) => (await import("./direct/drawing-revision")).drawingCompareRevisionsHandler(input as never, ctx),
  "drawing.extrude": drawingExtrudeHandler,
};

const LAZY_HANDLERS: Partial<Record<OperationName, () => Promise<OperationHandler>>> = {
  "capabilities": async () => (await import("./runtime/operations")).capabilitiesHandler,
  "doctor": async () => (await import("./runtime/operations")).doctorHandler,
  "version": async () => (await import("./runtime/operations")).versionHandler,
  "tools.list": async () => (await import("./runtime/operations")).toolsListHandler,
  "tools.schema": async () => (await import("./runtime/operations")).toolsSchemaHandler,
  "assembly.inspect": async () => (await import("./assembly")).assemblyInspectHandler,
  "assembly.verify": async () => (await import("./assembly")).assemblyVerifyHandler,
  "assembly.verifyBundle": async () => (await import("./assembly")).assemblyVerifyBundleHandler,
  "assembly.collision": async () => (await import("./assembly")).assemblyCollisionHandler,
  "assembly.clearance": async () => (await import("./assembly")).assemblyClearanceHandler,
  "assembly.motion": async () => (await import("./assembly")).assemblyMotionHandler,
  "assembly.removal": async () => (await import("./assembly")).assemblyRemovalHandler,
  "assembly.toolAccess": async () => (await import("./assembly")).assemblyToolAccessHandler,
  "skill.list": async () => (await import("./knowledge")).skillListHandler,
  "skill.get": async () => (await import("./knowledge")).skillGetHandler,
  "case.search": async () => (await import("./knowledge")).caseSearchHandler,
  "case.get": async () => (await import("./knowledge")).caseGetHandler,
  "case.apply": async () => (await import("./knowledge")).caseApplyHandler,
  "case.toSkill": async () => (await import("./knowledge")).caseToSkillHandler,
  "memory.list": async () => (await import("./knowledge")).memoryListHandler,
  "memory.export": async () => (await import("./knowledge")).memoryExportHandler,
  "memory.import": async () => (await import("./knowledge")).memoryImportHandler,
  "job.create": async () => (await import("./jobs")).jobCreateHandler,
  "job.get": async () => (await import("./jobs")).jobGetHandler,
  "job.list": async () => (await import("./jobs")).jobListHandler,
  "job.cancel": async () => (await import("./jobs")).jobCancelHandler,
  "job.logs": async () => (await import("./jobs")).jobLogsHandler,
  "job.artifacts": async () => (await import("./jobs")).jobArtifactsHandler,
  "job.events": async () => (await import("./jobs")).jobEventsHandler,
  "job.process": async () => (await import("./jobs")).jobProcessHandler,
  "job.edit": async () => (await import("./jobs")).jobEditHandler,
  "job.clarify": async () => (await import("./jobs/agent")).jobClarifyHandler,
  "job.repair": async () => (await import("./jobs/agent")).jobRepairHandler,
  "job.visualRepair": async () => (await import("./jobs/agent")).jobVisualRepairHandler,
  "version.list": async () => (await import("./jobs")).versionListHandler,
  "version.get": async () => (await import("./jobs")).versionGetHandler,
  "version.compare": async () => (await import("./jobs")).versionCompareHandler,
  "version.restore": async () => (await import("./jobs")).versionRestoreHandler,
  "outcome.accept": async () => (await import("./jobs")).outcomeAcceptHandler,
  "outcome.reject": async () => (await import("./jobs")).outcomeRejectHandler,
  "evidence.get": async () => (await import("./jobs")).evidenceGetHandler,
  "evidence.export": async () => (await import("./jobs")).evidenceExportHandler,
  "watch.start": async () => (await import("./watch")).watchStartHandler,
  "watch.sync": async () => (await import("./watch")).watchSyncHandler,
};

export const IMPLEMENTED_OPERATIONS: ReadonlySet<OperationName> = new Set([
  ...(Object.keys(DIRECT_HANDLERS) as OperationName[]),
  ...(Object.keys(LAZY_HANDLERS) as OperationName[]),
]);

export async function getHandler(name: OperationName): Promise<OperationHandler | null> {
  const direct = DIRECT_HANDLERS[name];
  if (direct) return direct;
  const loader = LAZY_HANDLERS[name];
  return loader ? loader() : null;
}
