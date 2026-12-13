'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  normalizeWatchEvent,
  normalizeWatchState,
  parseWatchQuery,
  type WatchStateView,
  type WatchTarget,
} from './watch-bridge-client'

/*
 * The workspace-side subscriber to the watch bridge.
 *
 * It opens one EventSource on <bridge>/events, listens to every event name the
 * bridge emits (a named SSE event never reaches onmessage), reads /state once so a
 * page opened after a build still shows the published generation, and closes the
 * stream on unmount or when the session reports that it closed.
 */

/** Every event type declared in src/lib/core/watch/types.ts. */
export const WATCH_EVENT_TYPES = [
  'ready',
  'change',
  'build-start',
  'build-success',
  'build-error',
  'superseded',
  'source-missing',
  'closed',
] as const

export type WatchConnectionStatus = 'connecting' | 'live' | 'reconnecting' | 'closed' | 'error'

export interface WatchTargetState {
  target: WatchTarget | null
  /** Why a ?watch= URL was refused, when it was. */
  error: string | null
}

/**
 * Read ?watch= / ?source= from the address bar.
 *
 * window.location is read in an effect rather than through next/navigation so the
 * workspace page does not need a Suspense boundary for a search-param hook, and so
 * the same component still renders on the server.
 */
export function useWatchTarget(): WatchTargetState {
  const [value, setValue] = useState<WatchTargetState>({ target: null, error: null })

  useEffect(() => {
    const read = () => setValue(parseWatchQuery(window.location.search))
    read()
    window.addEventListener('popstate', read)
    return () => window.removeEventListener('popstate', read)
  }, [])

  return value
}

export interface UseWatchBridgeResult {
  status: WatchConnectionStatus
  state: WatchStateView | null
  message: string | null
  error: string | null
  reconnect: () => void
}

function parseData(data: unknown): unknown {
  if (typeof data !== 'string') return null
  try {
    return JSON.parse(data)
  } catch {
    return null
  }
}

export function useWatchBridge(target: WatchTarget | null): UseWatchBridgeResult {
  const bridgeUrl = target?.bridgeUrl ?? null
  const [status, setStatus] = useState<WatchConnectionStatus>('connecting')
  const [state, setState] = useState<WatchStateView | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const generationRef = useRef(0)

  const reconnect = useCallback(() => setAttempt((value) => value + 1), [])

  useEffect(() => {
    if (!bridgeUrl) return
    if (typeof window === 'undefined' || typeof EventSource === 'undefined') {
      setStatus('error')
      setError('This browser cannot subscribe to server-sent events, so watch mode is unavailable.')
      return
    }

    let cancelled = false
    generationRef.current = 0
    setState(null)
    setStatus('connecting')
    setError(null)

    /* A state can only move forward: an event that arrives after a reconnect must
       never put an older generation back on screen. */
    const apply = (next: WatchStateView): void => {
      if (generationRef.current > next.generation) return
      generationRef.current = next.generation
      setState(next)
    }

    const readState = async (): Promise<void> => {
      try {
        const response = await fetch(bridgeUrl + '/state', { cache: 'no-store' })
        if (!response.ok) throw new Error('The watch bridge answered ' + response.status + ' for /state.')
        const next = normalizeWatchState(await response.json())
        if (!cancelled && next) apply(next)
      } catch (cause) {
        if (!cancelled) setError(cause instanceof Error ? cause.message : 'The watch bridge is not reachable.')
      }
    }
    void readState()

    const source = new EventSource(bridgeUrl + '/events')
    const handle = (event: Event): void => {
      if (cancelled) return
      const parsed = normalizeWatchEvent(parseData((event as MessageEvent).data))
      if (!parsed) return
      apply(parsed.state)
      setMessage(parsed.message)
      setError(null)
      if (parsed.type === 'closed') {
        setStatus('closed')
        source.close()
      } else {
        setStatus('live')
      }
    }

    for (const type of WATCH_EVENT_TYPES) source.addEventListener(type, handle)
    source.onopen = () => {
      if (cancelled) return
      setStatus('live')
      setError(null)
      void readState()
    }
    source.onerror = () => {
      if (cancelled) return
      /* EventSource reconnects on its own; say so instead of claiming the session died. */
      setStatus('reconnecting')
    }

    return () => {
      cancelled = true
      for (const type of WATCH_EVENT_TYPES) source.removeEventListener(type, handle)
      source.onopen = null
      source.onerror = null
      source.close()
    }
  }, [bridgeUrl, attempt])

  return { status, state, message, error, reconnect }
}
