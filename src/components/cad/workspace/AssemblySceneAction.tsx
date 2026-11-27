'use client'

import * as React from 'react'
import dynamic from 'next/dynamic'
import { useI18n } from '@/components/i18n-provider'
import {
  fetchAssemblyScene,
  type AssemblyScene,
  type AssemblyScenePoseFocus,
} from './assembly-scene-data'

const AssemblySceneViewer = dynamic(
  () => import('./AssemblySceneViewer').then(module => ({ default: module.AssemblySceneViewer })),
  { ssr: false },
)

/** No network request or WebGL context is created until the user clicks. */
export function AssemblySceneAction({
  jobId,
  sourceSha256,
  specSha256,
  poseFocus,
  savedReplay,
}: {
  jobId: string
  sourceSha256: string
  specSha256: string
  poseFocus?: AssemblyScenePoseFocus
  savedReplay?: { snapshotId: string; archiveSha256: string }
}) {
  const { t } = useI18n()
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState('')
  const [loaded, setLoaded] = React.useState<{ key: string; scene: AssemblyScene } | null>(null)
  const key = [jobId, sourceSha256, specSha256, savedReplay?.snapshotId ?? 'current',
    savedReplay?.archiveSha256 ?? '', JSON.stringify(poseFocus ?? null)].join(':')
  const scene = loaded?.key === key ? loaded.scene : null

  const open = async () => {
    if (loading) return
    setLoading(true)
    setError('')
    setLoaded(null)
    try {
      const next = await fetchAssemblyScene(jobId, sourceSha256, specSha256, fetch, {
        ...(poseFocus ? { focus: poseFocus } : {}),
        ...(savedReplay ? { savedReplay } : {}),
      })
      setLoaded({ key, scene: next })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Assembly scene is unavailable.')
    } finally {
      setLoading(false)
    }
  }

  return <div className="mt-2 rounded border border-[color:var(--shell-hairline)] p-2 text-xs">
    <button
      type="button"
      disabled={loading}
      onClick={() => void open()}
      className="rounded border border-[color:var(--shell-hairline)] px-2 py-1"
    >
      {loading
        ? t('Loading full assembly scene…')
        : savedReplay
          ? t('View collision in full assembly')
          : t('View full assembly in 3D')}
    </button>
    <p className="mt-1 text-[var(--shell-text-label)]">
      {savedReplay
        ? t('Loads the saved collision bundle, verifies both witness mesh hashes and overlays the measured pose across the complete assembly. No export or model call.')
        : t('Loads the current authenticated part bundle on demand, verifies every STL hash and places every generated instance. No export or model call.')}
    </p>
    {error && <p role="alert" className="mt-1 text-[var(--shell-fail)]">
      {t('Assembly scene unavailable')}: {error}
    </p>}
    {scene && <AssemblySceneViewer scene={scene} />}
  </div>
}
