import { claimJobExecution, canProcessJobState, JobExecutionConflict, JobExecutionStopped } from '@/lib/pipeline/job-execution'
import { NextRequest, NextResponse } from 'next/server'
import { appendMotionEvidence } from '@/lib/validation/motion-contract'
import { sanitizeRenderLogForClient, toPublicJob } from '@/lib/public-job'
import { db } from '@/lib/db'
import { getJobAccessScope, jobAccessFilter } from '@/lib/job-session'
import { trackVersion } from '@/lib/version-tracker'
import { appendLog, parameterDefsToValues } from '@/lib/stores/job-store'
import { recordJobOutcomeSafe } from '@/lib/outcome/job-outcome'
import { sanitizeGeneratedScadSource } from '@/lib/tools/scad-sanitizer'
import {
  extractParameterDefsFromScad,
  mergeExtractedParameters,
} from '@/lib/tools/scad-parameter-extractor'
import { buildRenderFailureLog, renderScadArtifacts } from '@/lib/tools/scad-renderer'
import {
  invalidateValidationCacheEntry,
  getCriticalValidationFailures,
  validateRenderedArtifacts,
} from '@/lib/tools/validation-tool'
import { buildJobQuality } from '@/lib/validation/job-quality'
import { evaluateDeliveryDecision } from '@/lib/validation/delivery-decision'
import { recordArtifactVersion } from '@/lib/artifacts/artifact-version'
import type { ParameterDef, RenderedArtifacts } from '@/lib/harness/types'
import { ASSEMBLY_REPAIR_CHECKER_VERSION, ASSEMBLY_REPAIR_LEDGER_FIELD, parseStoredRepairEvent } from '@/lib/assembly/repair-ledger'
import { fingerprintRequirementState } from '@/lib/assembly/evidence-snapshot-record'
import { assemblySourceHash, readAssemblySpecification } from '@/lib/pipeline/assembly-spec-record'
import { readRequirementContract } from '@/lib/requirements/requirement-contract-record'

export const maxDuration = 300

interface RouteParams {
  params: Promise<{ id: string }>
}

function inferParameterState(scadSource: string, existingSchemaStr: string | null, existingValuesStr: string | null) {
  const existingValues = (() => {
    if (!existingValuesStr) return {} as Record<string, number>
    try {
      return JSON.parse(existingValuesStr) as Record<string, number>
    } catch {
      return {} as Record<string, number>
    }
  })()

  const existingSchema = (() => {
    if (!existingSchemaStr) return [] as ParameterDef[]
    try {
      const parsed = JSON.parse(existingSchemaStr) as { parameters?: ParameterDef[] } | ParameterDef[]
      return Array.isArray(parsed) ? parsed : (parsed.parameters || [])
    } catch {
      return []
    }
  })()

  const extractedParameters = extractParameterDefsFromScad(scadSource)
  if (extractedParameters.length === 0) {
    return {
      parameterSchema: existingSchemaStr,
      parameterValues: existingValuesStr,
      wallThickness: existingValues.wall_thickness ?? 2,
    }
  }

  const nextSchema = mergeExtractedParameters(extractedParameters, existingSchema)
  const extractedValues = parameterDefsToValues(nextSchema)

  return {
    parameterSchema: JSON.stringify(nextSchema),
    parameterValues: JSON.stringify(extractedValues),
    wallThickness: typeof extractedValues.wall_thickness === "number"
      ? extractedValues.wall_thickness : existingValues.wall_thickness ?? 2,
  }
}

export async function POST(
  request: NextRequest,
  { params }: RouteParams
) {
  const { id } = await params

  try {
    const access = await getJobAccessScope(request)
    if (!access) {
      return NextResponse.json({ error: 'Browser session required' }, { status: 401 })
    }
    const job = await db.job.findFirst({ where: { id, ...jobAccessFilter(access) } })
    if (!job) {
      return NextResponse.json({ error: 'Job not found' }, { status: 404 })
    }

    const body = await request.json()
    const { scadSource: nextSource, repairEventId } = body ?? {}
    if (typeof nextSource !== 'string') {
      return NextResponse.json({ error: 'scadSource must be a string' }, { status: 400 })
    }

    if (!canProcessJobState(job.state)) {
      return NextResponse.json({ error: 'Job is already running' }, { status: 409 })
    }
    const scadSource = sanitizeGeneratedScadSource(nextSource)
    if (repairEventId !== undefined) {
      if (typeof repairEventId !== 'string' || !repairEventId.startsWith('assembly-repair:') || repairEventId.length > 200) {
        return NextResponse.json({ error: 'Invalid repair review reference' }, { status: 400 })
      }
      const row = await db.jobVersion.findFirst({
        where: { id: repairEventId, jobId: id, field: ASSEMBLY_REPAIR_LEDGER_FIELD },
        select: { newValue: true },
      })
      const event = parseStoredRepairEvent(row?.newValue)
      if (job.state !== 'DELIVERED' || !event || event.checkerVersion !== ASSEMBLY_REPAIR_CHECKER_VERSION ||
          event.state !== 'FINISHED' || event.jobId !== id ||
          event.terminal?.reviewCandidateScad !== scadSource || scadSource !== nextSource ||
          event.terminal.finalScadSha256 !== assemblySourceHash(scadSource) ||
          event.sourceSha256 !== assemblySourceHash(job.scadSource)) {
        return NextResponse.json({ error: 'This repair candidate is unavailable for the current source.' }, { status: 409 })
      }
      const [spec, requirements] = await Promise.all([
        readAssemblySpecification(id, job.scadSource),
        readRequirementContract(id, job.inputRequest),
      ])
      if (spec?.stale || spec?.specSha256 !== event.specificationSha256 || !requirements.evidenceCurrent ||
          requirements.contractSha256 !== event.contractSha256 ||
          fingerprintRequirementState(requirements) !== event.requirementFingerprint) {
        return NextResponse.json({ error: 'The assembly or confirmed requirements changed. Run repair again to review a current candidate.' }, { status: 409 })
      }
    }
    const execution = await claimJobExecution(job, 'DEBUGGING')
    const encoder = new TextEncoder()
    const stream = new ReadableStream({
      async start(controller) {
        let streamClosed = false
        function sendEvent(data: Record<string, unknown>) {
          if (streamClosed) return
          try { controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`)) } catch { streamClosed = true }
        }
        function closeStream() {
          if (streamClosed) return
          streamClosed = true
          try { controller.close() } catch { /* Client disconnected. */ }
        }

        try {
          const parameterState = inferParameterState(scadSource, job.parameterSchema, job.parameterValues)

          await trackVersion(id, 'scadSource', job.scadSource, scadSource, 'ai_apply')
          // Applying a new SCAD source is a user-authored edit, recorded as an outcome
          // event rather than folded into the pipeline state.
          await recordJobOutcomeSafe({
            jobId: id,
            kind: 'user_edited',
            source: 'user',
            detail: { field: 'scad_source', changedBy: 'ai_apply' },
          })

          const scadUpdatedJob = await execution.update({
            where: { id },
            data: {
              state: 'SCAD_GENERATED',
              scadSource,
              stlPath: null,
              pngPath: null,
              renderLog: null,
              validationResults: null, validationReportJson: null, qualityScore: null,
              visualRepairReportJson: null, reportPath: null,
              parameterSchema: parameterState.parameterSchema,
              parameterValues: parameterState.parameterValues,
              generationPath: 'manual_scad_apply',
              executionLogs: appendLog(job.executionLogs, 'SCAD_APPLIED', 'Applied SCAD source and started rebuild'),
              completedAt: null,
            },
          })

          sendEvent({
            state: 'SCAD_GENERATED',
            step: 'scad_applied',
            message: 'SCAD applied. Rebuilding render and refreshing parameters...',
            scadSource,
            parameterSchema: parameterState.parameterSchema,
            parameterValues: parameterState.parameterValues,
            generationPath: 'manual_scad_apply',
          })

          sendEvent({
            state: 'SCAD_GENERATED',
            step: 'rendering',
            message: 'Rendering STL and preview image with current SCAD...',
          })

          let renderedArtifacts: RenderedArtifacts | null = null
          try {
            sendEvent({ state: 'SCAD_GENERATED', step: 'rendering', message: 'Generating STL...' })
            sendEvent({ state: 'SCAD_GENERATED', step: 'rendering', message: 'Generating PNG preview...' })
            renderedArtifacts = await renderScadArtifacts(id, scadSource, undefined, execution.assertActive)
            invalidateValidationCacheEntry(renderedArtifacts.stlFilePath, id)
          } catch (error) {
            if (error instanceof JobExecutionStopped) throw error
            const renderError = error instanceof Error ? error.message : 'Unknown OpenSCAD render error'
            const quality = buildJobQuality({
              state: 'GEOMETRY_FAILED',
              scadSource,
              stlPath: null,
              pngPath: null,
              validationResults: [],
            })
            const failedJob = await execution.update({
              where: { id },
              data: {
                state: 'GEOMETRY_FAILED',
                stlPath: null,
                pngPath: null,
                renderLog: JSON.stringify(buildRenderFailureLog(0, [renderError])),
                qualityScore: quality.qualityScore,
                validationReportJson: quality.validationReportJson,
                executionLogs: appendLog(scadUpdatedJob.executionLogs, 'GEOMETRY_FAILED', `Applied SCAD render failed: ${renderError}`),
              },
            })

            sendEvent({
              state: 'GEOMETRY_FAILED',
              step: 'render_failed',
              message: 'Applied SCAD could not be rendered.',
              error: renderError,
              qualityReport: quality.readiness,
              job: toPublicJob(failedJob),
            })
            closeStream()
            return
          }

          if (!renderedArtifacts) {
            throw new Error('OpenSCAD render did not return artifact paths')
          }

          const renderedJob = await execution.update({
            where: { id },
            data: {
              state: 'RENDERED',
              stlPath: renderedArtifacts.stlPath,
              pngPath: renderedArtifacts.pngPath,
              renderLog: JSON.stringify(renderedArtifacts.renderLog),
              executionLogs: appendLog(
                (await db.job.findUnique({ where: { id } }))?.executionLogs,
                'RENDERED',
                `Applied SCAD rendered successfully (${renderedArtifacts.renderLog.render_time_ms}ms)`
              ),
            },
          })

          sendEvent({
            state: 'RENDERED',
            step: 'rendered',
            message: 'Applied SCAD rendered successfully',
            stlPath: renderedJob.stlPath,
            pngPath: renderedJob.pngPath,
            renderLog: sanitizeRenderLogForClient(renderedJob.renderLog),
          })

          sendEvent({
            state: 'RENDERED',
            step: 'validating',
            message: 'Running mesh and visual design-intent validation...',
          })
          await execution.assertActive()
          let storedValidationTargets: import('@/lib/harness/types').CadValidationTargets | undefined
          try {
            storedValidationTargets = job.validationTargetsJson
              ? JSON.parse(job.validationTargetsJson)
              : undefined
          } catch {
            storedValidationTargets = undefined
          }
          const validationResults = await validateRenderedArtifacts({
            jobId: id,
            inputRequest: job.inputRequest ?? 'generic part',
            partFamily: job.partFamily,
            scadSource,
            stlFilePath: renderedArtifacts.stlFilePath,
            previewImagePath: renderedArtifacts.pngFilePath,
            wallThickness: parameterState.wallThickness,
            renderLog: renderedArtifacts.renderLog,
            validationTargets: storedValidationTargets,
            skipVisual: true,
          })
          appendMotionEvidence(validationResults, { inputRequest: job.inputRequest ?? 'generic part', intentResult: job.intentResult, scadSource })
          const criticalFailures = getCriticalValidationFailures(validationResults)
          const decision = evaluateDeliveryDecision({
            validationResults,
            criticalFailuresOverride: criticalFailures,
          })
          const quality = buildJobQuality({
            state: decision.state,
            scadSource,
            stlPath: renderedArtifacts.stlPath,
            pngPath: renderedArtifacts.pngPath,
            validationResults,
          })

          await recordArtifactVersion({
            jobId: id,
            scadSource,
            artifacts: renderedArtifacts,
            validationResults,
          })

          if (!decision.deliverable) {
            const hasCriticalFailures = decision.criticalFailures.length > 0
            const reviewJob = await execution.update({
              where: { id },
              data: {
                state: 'HUMAN_REVIEW',
                completedAt: null,
                validationResults: JSON.stringify(validationResults),
                qualityScore: quality.qualityScore,
                validationReportJson: quality.validationReportJson,
                executionLogs: appendLog(
                  (await db.job.findUnique({ where: { id } }))?.executionLogs,
                  'HUMAN_REVIEW',
                  hasCriticalFailures
                    ? `Applied SCAD rendered artifacts kept for review; validation blockers: ${decision.criticalFailures.map((rule) => `${rule.rule_id} ${rule.rule_name}`).join(', ')}`
                    : `Applied SCAD rendered artifacts kept for review; assembly verification requires review (${decision.reviewReasons.join(', ')})`
                ),
              },
            })

            sendEvent({
              state: 'HUMAN_REVIEW',
              step: hasCriticalFailures ? 'validation_failed' : 'validated',
              message: hasCriticalFailures
                ? 'Applied SCAD rendered successfully; validation blockers require review or repair before export.'
                : 'Assembly verification requires review. Source, artifacts and measurement details are saved.',
              validationResults,
              qualityReport: quality.readiness,
              job: toPublicJob(reviewJob),
            })
            closeStream()
            return
          }

          const validatedJob = await execution.update({
            where: { id },
            data: {
              state: 'VALIDATED',
              validationResults: JSON.stringify(validationResults),
              qualityScore: quality.qualityScore,
              validationReportJson: quality.validationReportJson,
              executionLogs: appendLog(
                (await db.job.findUnique({ where: { id } }))?.executionLogs,
                'VALIDATED',
                (() => {
                  const actionable = validationResults.filter((rule) => !rule.message.toLowerCase().startsWith('skipped'))
                  const skipped = validationResults.length - actionable.length
                  return `Applied SCAD validation passed: ${actionable.filter((rule) => rule.passed).length}/${actionable.length} actionable rules passed` +
                    (skipped > 0 ? `, ${skipped} skipped` : ' [real mesh analysis]')
                })()
              ),
            },
          })

          sendEvent({
            state: 'VALIDATED',
            step: 'validated',
            message: 'Applied SCAD validated successfully',
            validationResults,
            qualityReport: quality.readiness,
          })

          const finalJob = await execution.update({
            where: { id },
            data: {
              state: 'DELIVERED',
              completedAt: new Date(),
              executionLogs: appendLog(validatedJob.executionLogs, 'DELIVERED', 'Applied SCAD rebuild completed successfully'),
            },
          })

          sendEvent({
            state: 'DELIVERED',
            step: 'delivered',
            message: 'Applied SCAD saved, rendered, and delivered.',
            job: toPublicJob(finalJob),
          })
          closeStream()
        } catch (error) {
          if (error instanceof JobExecutionStopped) {
            sendEvent({ step: 'cancelled', state: 'CANCELLED', message: error.message })
            return
          }
          try {
            await execution.update({ data: { state: 'HUMAN_REVIEW', completedAt: null } })
          } catch (recoveryError) {
            if (!(recoveryError instanceof JobExecutionStopped)) console.error('Apply recovery failed:', recoveryError)
          }
          console.error('Apply SCAD error:', error)
          const message = error instanceof Error ? error.message : 'Failed to apply SCAD source'
          sendEvent({ type: 'error', message })
          closeStream()
        } finally {
          await execution.release()
          closeStream()
        }
      },
    })

    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      },
    })
  } catch (error) {
    if (error instanceof JobExecutionConflict) return NextResponse.json({ error: error.message }, { status: 409 })
    console.error('Apply SCAD route error:', error)
    return NextResponse.json({ error: 'Failed to apply SCAD source' }, { status: 500 })
  }
}
