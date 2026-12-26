import { revisedPrimitiveBounds } from "@/lib/intake/primitive-request";
import type { Job } from "@prisma/client";
import type { CadValidationTargets } from "@/lib/harness/types";
import { claimJobExecution, JobExecutionConflict, JobExecutionStopped } from "./job-execution";
import { appendLog, parameterDefsToValues } from "@/lib/stores/job-store";
import { trackVersion } from "@/lib/version-tracker";
import { recordJobOutcomeSafe } from "@/lib/outcome/job-outcome";
import { writeScadParameters } from "@/lib/tools/scad-parameter-writer";
import { extractParameterDefsFromScad, withSourceParameterMetadata } from "@/lib/tools/scad-parameter-extractor";
import { renderScadArtifacts, buildRenderFailureLog } from "@/lib/tools/scad-renderer";
import { invalidateValidationCacheEntry, validateRenderedArtifacts } from "@/lib/tools/validation-tool";
import { appendMotionEvidence } from "@/lib/validation/motion-contract";
import { buildJobQuality } from "@/lib/validation/job-quality";
import { evaluateDeliveryDecision } from "@/lib/validation/delivery-decision";

export class ParameterValidationError extends Error {
  constructor(public validationErrors: string[]) {
    super("Parameter validation failed");
  }
}

function parseJson<T>(raw: string | null, fallback: T): T {
  try { return raw ? JSON.parse(raw) ?? fallback : fallback; } catch { return fallback; }
}

const EDITABLE_STATES = ["NEW", "CANCELLED", "DELIVERED", "HUMAN_REVIEW", "GEOMETRY_FAILED", "RENDER_FAILED", "VALIDATION_FAILED"];

export async function updateJobParameters(job: Job, parameters: Record<string, unknown>, recheck = false, replacement?: string) {
  if (!EDITABLE_STATES.includes(job.state)) throw new JobExecutionConflict();
  const parsed = parseJson<Record<string, unknown> | Record<string, unknown>[]>(job.parameterSchema, []);
  const storedSchema = Array.isArray(parsed) ? parsed : Array.isArray(parsed.parameters) ? parsed.parameters as Record<string, unknown>[] : [];
  const schema = withSourceParameterMetadata(storedSchema, job.scadSource ?? "");
  const currentValues = parseJson<Record<string, unknown>>(job.parameterValues, {});
  const errors: string[] = [];
  for (const [key, value] of Object.entries(parameters)) {
    const definition = schema.find((entry) => entry.key === key);
    if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) || (storedSchema.length && !definition)) {
      errors.push(`Unknown parameter '${key}'`);
      continue;
    }
    if (definition?.editable === false) errors.push(`Parameter '${key}' is not editable`);
    const kind = String(definition?.kind ?? "");
    if (!["number", "string", "boolean"].includes(typeof value) ||
      (typeof value === "number" && !Number.isFinite(value))) {
      errors.push(`Parameter '${key}' has an unsupported value`);
    }
    if (["number", "float", "integer"].includes(kind)) {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        errors.push(`Parameter '${key}' must be a finite number`);
        continue;
      }
      const explicit = definition?.numericConstraints;
      const limits = explicit && typeof explicit === "object" && !Array.isArray(explicit)
        ? explicit as Record<string, unknown> : definition;
      if (limits === definition && kind === "integer" && !Number.isInteger(value)) errors.push(`Parameter '${key}' must be an integer`);
      const min = limits?.min;
      const max = limits?.max;
      const step = limits?.step;
      if (typeof min === "number" && value < min) errors.push(`Parameter '${key}' is below minimum ${min}`);
      if (typeof max === "number" && value > max) errors.push(`Parameter '${key}' is above maximum ${max}`);
      if (typeof step === "number" && step > 0) {
        const offset = value - (typeof min === "number" ? min : 0);
        if (Math.abs(Math.round(offset / step) * step - offset) > 0.0001) errors.push(`Parameter '${key}' does not match step ${step}`);
      }
    }
    if (kind === "boolean" && typeof value !== "boolean") errors.push(`Parameter '${key}' must be boolean`);
    if (kind === "string" && typeof value !== "string") errors.push(`Parameter '${key}' must be a string`);
  }
  if (errors.length) throw new ParameterValidationError(errors);
  const extracted = replacement ? extractParameterDefsFromScad(replacement) : null;
  const values = extracted ? parameterDefsToValues(extracted) : { ...currentValues, ...parameters };
  const targets = parseJson<CadValidationTargets | undefined>(job.validationTargetsJson, undefined);
  const design = parseJson<{ intake_mode?: string }>(job.designResult, {});
  const intent = parseJson<{ interpretations?: { objectKind: string }[] }>(job.intentResult, {});
  const revised = !replacement && design.intake_mode === "primitive" && Array.isArray(targets?.expected_bbox)
    ? revisedPrimitiveBounds(intent.interpretations?.[0]?.objectKind ?? "", targets.expected_bbox, currentValues, parameters)
    : null;
  if (targets && revised) {
    const oldConstraint = `XYZ extents in mm: ${targets.expected_bbox.join(" × ")}`;
    targets.required_feature_checks = targets.required_feature_checks.map(check =>
      check === oldConstraint ? `XYZ extents in mm: ${revised.join(" × ")}` : check);
    targets.expected_bbox = revised;
  }
  const source = replacement ?? (recheck ? job.scadSource : job.scadSource ? writeScadParameters(job.scadSource, values) : null);
  const execution = await claimJobExecution(job, "DEBUGGING");
  let stage: "save" | "render" | "validate" = "save";
  try {
    if (recheck) {
      await execution.update({ data: {
        executionLogs: appendLog(job.executionLogs, "RECHECK", "Rechecking current OpenSCAD source"),
        validationResults: null, validationReportJson: null, qualityScore: null, completedAt: null,
        visualRepairReportJson: null, reportPath: null, stlPath: null, pngPath: null, renderLog: null,
      } });
    } else {
      await execution.update({ data: {
        scadSource: source,
        ...(revised ? { validationTargetsJson: JSON.stringify(targets) } : {}),
        parameterValues: JSON.stringify(values),
        // Schema values remain reset defaults; current values live in SCAD and parameterValues.
        parameterSchema: extracted ? JSON.stringify(extracted) : !storedSchema.length || (schema.length === storedSchema.length && schema.every((entry, index) => entry === storedSchema[index]))
          ? job.parameterSchema : JSON.stringify(Array.isArray(parsed) ? schema : { ...parsed, parameters: schema }),
        stlPath: null, pngPath: null, renderLog: null, reportPath: null,
        validationResults: null, validationReportJson: null, qualityScore: null,
        visualRepairReportJson: null,
        executionLogs: replacement ? appendLog(job.executionLogs, "HOST_SOURCE", "Rebuilding source supplied by the calling agent") : appendLog(job.executionLogs, "PARAMETERS_UPDATED", `Updated parameters: ${Object.keys(parameters).join(", ")}`),
      } });
      await trackVersion(job.id, "parameters", job.parameterValues, JSON.stringify(values));
      await trackVersion(job.id, "scadSource", job.scadSource, source);
      // A user-authored parameter change is an outcome event: the first result was not
      // final. It is not a decision, so it never counts as success or failure.
      if (!replacement) await recordJobOutcomeSafe({
        jobId: job.id,
        kind: "user_edited",
        source: "user",
        detail: { field: "parameters", keys: Object.keys(parameters) },
      });
      if (!source || (!replacement && (job.state === "NEW" || job.state === "CANCELLED"))) {
        const updated = await execution.update({ data: { state: job.state } });
        return { job: updated, rendered: false, parameterValues: values };
      }
    }
    if (!source) throw new ParameterValidationError(["Recheck requires existing source"]);
    stage = "render";
    const artifacts = await renderScadArtifacts(job.id, source, undefined, execution.assertActive);
    invalidateValidationCacheEntry(artifacts.stlFilePath, job.id);
    await execution.update({ data: {
      state: "RENDERED", stlPath: artifacts.stlPath, pngPath: artifacts.pngPath,
      renderLog: JSON.stringify(artifacts.renderLog),
    } });
    stage = "validate";
    await execution.assertActive();
    const results = await validateRenderedArtifacts({
      jobId: job.id, inputRequest: job.inputRequest, partFamily: job.partFamily,
      scadSource: source, stlFilePath: artifacts.stlFilePath, previewImagePath: artifacts.pngFilePath,
      wallThickness: typeof values.wall_thickness === "number" ? values.wall_thickness : 2,
      renderLog: artifacts.renderLog,
      validationTargets: targets, skipVisual: true,
    });
    appendMotionEvidence(results, { inputRequest: job.inputRequest, intentResult: job.intentResult, scadSource: source });
    const decision = evaluateDeliveryDecision({ validationResults: results });
    const state = decision.state;
    const quality = buildJobQuality({ state, scadSource: source, stlPath: artifacts.stlPath, pngPath: artifacts.pngPath, validationResults: results });
    const updated = await execution.update({ data: {
      state, validationResults: JSON.stringify(results), qualityScore: quality.qualityScore,
      validationReportJson: quality.validationReportJson,
      completedAt: state === "DELIVERED" ? new Date() : null,
    } });
    return { job: updated, rendered: true, parameterValues: values };
  } catch (error) {
    if (!(error instanceof JobExecutionStopped)) {
      try {
        await execution.update({ data: {
          state: stage === "validate" ? "VALIDATION_FAILED" : "GEOMETRY_FAILED",
          completedAt: null,
          ...(stage === "render" ? { stlPath: null, pngPath: null, renderLog: JSON.stringify(buildRenderFailureLog(0, [error instanceof Error ? error.message : "Parameter render failed"])) } : {}),
        } });
      } catch (recoveryError) {
        if (!(recoveryError instanceof JobExecutionStopped)) console.error("Parameter recovery failed", recoveryError);
      }
    }
    throw error;
  } finally {
    await execution.release();
  }
}
