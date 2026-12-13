'use client'

import dynamic from 'next/dynamic'
import { useCallback, useMemo } from 'react'
import { useI18n } from '@/components/i18n-provider'
import type { ViewCommand } from '@/components/cad/three-d-viewer'
import { buildWatchJob, watchArtifactUrl, type WatchTarget } from './watch-bridge-client'
import { useWatchBridge } from './useWatchBridge'

/*
 * The real viewport, subscribed to the watch bridge.
 *
 * This is not a second viewer: it mounts the same ThreeDViewer the job viewport
 * uses, on the same camera (viewCommand / onViewChange are the workspace's own
 * camera state, so the ViewCube keeps working), with preserveCamera so a new
 * generation does not throw away the orientation the user is watching from.
 *
 * What the bridge reports is drawn as plates over that viewport: connection
 * state, a rebuild line, actionable compile diagnostics, and the parameter
 * definitions of the current generation. A failed build leaves the last valid
 * geometry on screen, because the published artifact is still the last valid one.
 */

const ThreeDViewer = dynamic(
  () => import('@/components/cad/three-d-viewer').then(m => ({ default: m.ThreeDViewer })),
  { ssr: false, loading: () => null },
)

function formatValue(value: unknown): string {
  if (typeof value === 'number') return Number.isInteger(value) ? String(value) : value.toFixed(3).replace(/0+$/, '').replace(/\.$/, '')
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return '-'
  return JSON.stringify(value)
}

export function WatchViewportPanel({
  target,
  configError,
  viewCommand,
  onViewChange,
}: {
  target: WatchTarget | null
  /** Set when ?watch= named a bridge the workspace refuses to talk to. */
  configError?: string | null
  viewCommand?: ViewCommand | null
  onViewChange?: (camera: { azimuth: number; elevation: number }) => void
}) {
  const { t } = useI18n()
  const { status, state, message, error, reconnect } = useWatchBridge(target)

  const job = useMemo(
    () => (state && target ? buildWatchJob(state, target.bridgeUrl) : null),
    [state, target],
  )

  const handleDownloadStl = useCallback(() => {
    if (!state?.lastValid || !target) return
    const link = document.createElement('a')
    link.href = watchArtifactUrl(target.bridgeUrl, 'stl', state.lastValid.generation)
    link.download = 'watch-generation-' + state.lastValid.generation + '.stl'
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
  }, [state, target])

  const isBuilding = state?.status === 'building'
  const failure = state?.status === 'error' ? state : null
  const diagnostics = (failure?.diagnostics ?? []).slice(0, 6)
  const parameters = state?.parameters ?? []

  const connectionLine =
    status === 'live' ? t('Watch bridge connected')
    : status === 'connecting' ? t('Connecting to the watch bridge')
    : status === 'reconnecting' ? t('Reconnecting to the watch bridge')
    : status === 'closed' ? t('Watch session closed')
    : t('Watch bridge unavailable')

  return (
    <div className="cad-viewer-panel relative h-full w-full min-w-0 overflow-hidden" data-testid="watch-viewport">
      {job ? (
        <div className={isBuilding ? 'h-full w-full opacity-[0.42] transition-opacity' : 'h-full w-full'}>
          <ThreeDViewer
            job={job}
            hasStl
            preserveCamera
            viewCommand={viewCommand}
            onViewChange={onViewChange}
            onDownloadStl={handleDownloadStl}
          />
        </div>
      ) : (
        <div className="flex h-full w-full items-center justify-center px-6 text-center">
          <div className="flex max-w-sm flex-col gap-2">
            <span className="text-[13px] font-medium text-[var(--shell-text)]">
              {configError ? t('Watch mode is not available') : isBuilding ? t('Building the first generation') : t('Waiting for the first generation')}
            </span>
            <span className="text-[12px] text-[var(--shell-text-muted)]">
              {configError ?? message ?? t('The watch session publishes geometry as soon as the source compiles.')}
            </span>
          </div>
        </div>
      )}

      <div
        className="pointer-events-none absolute inset-x-2 top-[70px] z-10 flex flex-col items-center gap-2 min-[960px]:left-[300px] min-[960px]:right-[290px]"
        data-testid="watch-status"
      >
        <div className="pointer-events-auto w-full max-w-[460px] rounded-[9px] border border-[var(--shell-border)] bg-[var(--shell-module-solid)] px-3 py-2 shadow-[var(--shell-shadow)]">
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono text-[10px] uppercase tracking-[0.08em] text-[var(--shell-text-dim)]">
              {connectionLine}
            </span>
            <span className="font-mono text-[10px] tabular-nums text-[var(--shell-text-dim)]">
              {state ? 'gen ' + state.generation + ' · ' + state.builds + ' builds' : ''}
            </span>
          </div>

          {error && (
            <p className="mt-1 text-[12px] text-[var(--shell-fail)]">
              {error}
            </p>
          )}

          {isBuilding && (
            <p className="mt-1 text-[12px] text-[var(--shell-text-muted)]">
              {t('Rebuilding generation')} {state?.generation}
            </p>
          )}

          {failure && (
            <div className="mt-1 flex flex-col gap-1">
              <p className="text-[12px] font-medium text-[var(--shell-fail)]">
                {failure.lastError?.message ?? t('The source did not compile.')}
              </p>
              {diagnostics.map((line, index) => (
                <p key={index} className="font-mono text-[11px] text-[var(--shell-text-muted)]">
                  {line}
                </p>
              ))}
              <p className="text-[11px] text-[var(--shell-text-dim)]">
                {failure.lastValid
                  ? t('The last valid geometry is still on screen.') + ' (gen ' + failure.lastValid.generation + ')'
                  : t('No geometry has been published yet.')}
              </p>
            </div>
          )}

          {(status === 'reconnecting' || status === 'error' || status === 'closed') && (
            <button
              type="button"
              onClick={reconnect}
              className="mt-2 rounded-[4px] border border-[var(--shell-border)] px-2 py-1 text-[11px] text-[var(--shell-text)]"
            >
              {t('Reconnect')}
            </button>
          )}
        </div>
      </div>

      <div
        className="pointer-events-none absolute bottom-[150px] left-2 z-10 w-[260px] min-[960px]:left-[300px]"
        data-testid="watch-parameters"
      >
        <div className="pointer-events-auto rounded-[9px] border border-[var(--shell-border)] bg-[var(--shell-module-solid)] px-3 py-2 shadow-[var(--shell-shadow)]">
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono text-[10px] uppercase tracking-[0.08em] text-[var(--shell-text-dim)]">
              {t('Parameters')}
            </span>
            <span className="font-mono text-[10px] tabular-nums text-[var(--shell-text-dim)]">
              {state?.sourceSha256 ? state.sourceSha256.slice(0, 8) : ''}
            </span>
          </div>
          {parameters.length === 0 ? (
            <p className="mt-1 text-[12px] text-[var(--shell-text-muted)]">
              {t('The source declares no parameters.')}
            </p>
          ) : (
            <dl className="mt-1 flex max-h-[180px] flex-col gap-0.5 overflow-auto">
              {parameters.map((parameter) => (
                <div key={parameter.name} className="flex items-baseline justify-between gap-2">
                  <dt className="truncate text-[12px] text-[var(--shell-text)]">{parameter.name}</dt>
                  <dd className="font-mono text-[11px] tabular-nums text-[var(--shell-text-muted)]">
                    {formatValue(parameter.value)}
                  </dd>
                </div>
              ))}
            </dl>
          )}
        </div>
      </div>
    </div>
  )
}
