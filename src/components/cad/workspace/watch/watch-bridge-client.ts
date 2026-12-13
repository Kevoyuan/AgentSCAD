/*
 * Browser-side client for the watch bridge (src/lib/core/watch/bridge.ts).
 *
 * Pure functions only: no React, no fetch, no window, and no import from the
 * server-side watch modules, so the workspace bundle stays free of node:fs and
 * the logic can be tested without a browser and without a running bridge.
 *
 * The bridge speaks the shapes declared in src/lib/core/watch/types.ts. They are
 * re-declared here as views rather than imported, because a client component must
 * not pull the Node watch session into the browser bundle.
 */

import type { Job } from '@/components/cad/types'

export interface WatchParameterView {
  name: string
  value: unknown
  type?: string
  description?: string
  options?: unknown[]
}

export interface WatchArtifactView {
  generation: number
  sourceSha256: string
  triangles: number
  previewRenderer?: string
}

export interface WatchErrorView {
  code?: string
  stage?: string
  message?: string
  recoverable?: boolean
}

export interface WatchStateView {
  sessionId: string
  jobId: string | null
  sourcePath: string
  status: string
  generation: number
  sourceSha256: string | null
  dependencies: string[]
  parameters: WatchParameterView[]
  evidence: Array<{ id: string; status: string; reason?: string }>
  warnings: string[]
  diagnostics: string[]
  lastValid: WatchArtifactView | null
  lastError: WatchErrorView | null
  builds: number
  superseded: number
  updatedAt: string
}

export interface WatchEventView {
  type: string
  generation: number
  message: string
  changedFiles: string[]
  state: WatchStateView
  error: WatchErrorView | null
}

export interface WatchTarget {
  /** Origin only, e.g. http://127.0.0.1:53124 */
  bridgeUrl: string
  /** Workspace-relative path of the watched source, when the CLI sent one. */
  sourcePath: string | null
}

const LOOPBACK_HOST = /^(localhost|127\.0\.0\.1|\[::1\])$/

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function asError(value: unknown): WatchErrorView | null {
  const record = asRecord(value)
  if (!record) return null
  return {
    ...(typeof record.code === 'string' ? { code: record.code } : {}),
    ...(typeof record.stage === 'string' ? { stage: record.stage } : {}),
    ...(typeof record.message === 'string' ? { message: record.message } : {}),
    ...(typeof record.recoverable === 'boolean' ? { recoverable: record.recoverable } : {}),
  }
}

/**
 * Decide whether the page may talk to a bridge at all.
 *
 * The bridge is a loopback-only, read-only surface. A page that was handed any
 * other URL through the query string must refuse it rather than stream a remote
 * host into the viewport, so the origin is validated here and nowhere else.
 */
export function parseWatchQuery(search: string): { target: WatchTarget | null; error: string | null } {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search)
  const raw = params.get('watch')
  if (!raw) return { target: null, error: null }

  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return { target: null, error: 'The watch bridge URL in ?watch= is not a valid URL.' }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { target: null, error: 'The watch bridge URL must use http or https.' }
  }
  if (!LOOPBACK_HOST.test(url.hostname)) {
    return {
      target: null,
      error: 'The watch bridge must be on the loopback interface (127.0.0.1, localhost or [::1]); ' + url.hostname + ' was refused.',
    }
  }

  const source = params.get('source')
  return {
    target: { bridgeUrl: url.origin, sourcePath: source && source.trim() ? source : null },
    error: null,
  }
}

/**
 * URL of a published artifact for a generation.
 *
 * The generation is part of the query so every accepted generation is a distinct
 * URL: the viewport keys its scene on the mesh URL, and a browser cache must never
 * serve the previous mesh for a new generation.
 */
export function watchArtifactUrl(bridgeUrl: string, kind: 'stl' | 'png', generation: number): string {
  return bridgeUrl.replace(/\/$/, '') + '/artifacts/current.' + kind + '?g=' + generation
}

export function normalizeWatchState(raw: unknown): WatchStateView | null {
  const record = asRecord(raw)
  if (!record || typeof record.sessionId !== 'string') return null

  const parameters = Array.isArray(record.parameters)
    ? record.parameters
        .map((entry) => asRecord(entry))
        .filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry.name === 'string')
        .map((entry) => ({
          name: entry.name as string,
          value: entry.value ?? null,
          ...(typeof entry.type === 'string' ? { type: entry.type } : {}),
          ...(typeof entry.description === 'string' ? { description: entry.description } : {}),
          ...(Array.isArray(entry.options) ? { options: entry.options } : {}),
        }))
    : []

  const evidence = Array.isArray(record.evidence)
    ? record.evidence
        .map((entry) => asRecord(entry))
        .filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry.id === 'string')
        .map((entry) => ({
          id: entry.id as string,
          status: typeof entry.status === 'string' ? entry.status : 'NOT_RUN',
          ...(typeof entry.reason === 'string' ? { reason: entry.reason } : {}),
        }))
    : []

  const lastValidRecord = asRecord(record.lastValid)
  const lastValid: WatchArtifactView | null = lastValidRecord
    ? {
        generation: asNumber(lastValidRecord.generation),
        sourceSha256: typeof lastValidRecord.sourceSha256 === 'string' ? lastValidRecord.sourceSha256 : '',
        triangles: asNumber(lastValidRecord.triangles),
        ...(typeof lastValidRecord.previewRenderer === 'string'
          ? { previewRenderer: lastValidRecord.previewRenderer }
          : {}),
      }
    : null

  return {
    sessionId: record.sessionId,
    jobId: typeof record.jobId === 'string' ? record.jobId : null,
    sourcePath: typeof record.sourcePath === 'string' ? record.sourcePath : '',
    status: typeof record.status === 'string' ? record.status : 'idle',
    generation: asNumber(record.generation),
    sourceSha256: typeof record.sourceSha256 === 'string' ? record.sourceSha256 : null,
    dependencies: asStringArray(record.dependencies),
    parameters,
    evidence,
    warnings: asStringArray(record.warnings),
    diagnostics: asStringArray(record.diagnostics),
    lastValid,
    lastError: asError(record.lastError),
    builds: asNumber(record.builds),
    superseded: asNumber(record.superseded),
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : '',
  }
}

/** One bridge event; anything that is not a well-formed event is refused. */
export function normalizeWatchEvent(raw: unknown): WatchEventView | null {
  const record = asRecord(raw)
  if (!record || typeof record.type !== 'string') return null
  const state = normalizeWatchState(record.state)
  if (!state) return null
  return {
    type: record.type,
    generation: asNumber(record.generation, state.generation),
    message: typeof record.message === 'string' ? record.message : '',
    changedFiles: asStringArray(record.changedFiles),
    state,
    error: asError(record.error),
  }
}

/**
 * The published generation as the Job the existing 3D viewport already renders.
 *
 * The viewport is not replaced for watch mode: the real ThreeDViewer loads this
 * mesh, keeps its own controls, and the ViewCube keeps commanding the same camera.
 * `null` means no generation has been published yet, which the panel draws as its
 * own empty state instead of borrowing a job-state message that would be wrong.
 */
export function buildWatchJob(state: WatchStateView, bridgeUrl: string): Job | null {
  const valid = state.lastValid
  if (!valid) return null

  const values: Record<string, unknown> = {}
  for (const parameter of state.parameters) {
    const value = parameter.value
    if (typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean') {
      values[parameter.name] = value
    }
  }

  return {
    id: 'watch:' + state.sessionId,
    state: 'DELIVERED',
    inputRequest: state.sourcePath,
    customerId: null,
    modelId: null,
    partFamily: 'watch',
    builderName: 'watch',
    generationPath: 'watch',
    scadSource: null,
    parameterSchema: null,
    parameterValues: JSON.stringify(values),
    researchResult: null,
    intentResult: null,
    designResult: null,
    stlPath: watchArtifactUrl(bridgeUrl, 'stl', valid.generation),
    pngPath: watchArtifactUrl(bridgeUrl, 'png', valid.generation),
    renderLog: null,
    validationResults: null,
    executionLogs: null,
    notes: null,
    parentId: null,
    retryCount: 0,
    maxRetries: 0,
    createdAt: state.updatedAt,
    updatedAt: state.updatedAt,
    completedAt: null,
  }
}
