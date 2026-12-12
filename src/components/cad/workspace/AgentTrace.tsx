'use client'
import { useState } from 'react'
import { useI18n } from '@/components/i18n-provider'
import { getJobStateLabel, parseJSON, type Job } from '../types'

type Entry = { message: string; timestamp: string; step?: string; event?: string }
const tools: Record<string, string> = {
  research: 'Researching the request', intake: 'Interpreting the request', generate: 'Generate',
  render: 'Preparing STL geometry', compile: 'Compiling OpenSCAD geometry',
  validate: 'Checking geometry', visual: 'Visual review', repair: 'Repairing geometry',
}

export function AgentTrace({ job, events, running }: { job: Job; events: Entry[]; running: boolean }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const saved = parseJSON<Entry[]>(job.executionLogs, [])
  const logs = Array.isArray(saved) ? saved.filter(row => typeof row?.message === 'string') : []
  const updated = logs.at(-1)?.event
  const rows = events.length && (running || !['RECHECK', 'PARAMETERS_UPDATED'].includes(updated ?? '')) ? events : logs
  if (!rows.length) return null
  const last = rows[rows.length - 1]
  function label(row: Entry) {
    const [, name, status] = row.step?.split('/') ?? []
    if (!tools[name]) return row.message
    return [t(tools[name]), t(status), row.message].filter(Boolean).join(' · ')
  }
  return <section className="mb-1 rounded-md border border-[var(--shell-border)] bg-[var(--shell-module-solid)] text-[11px] text-[var(--shell-text-muted)]">
    <button type="button" className="linear-focus-ring flex w-full items-center gap-2 px-2 py-2 max-[959px]:min-h-11"
      aria-expanded={open} onClick={() => setOpen(!open)}>
      <span className="shrink-0">{t('Run history')}</span>
      <span className="min-w-0 flex-1 truncate text-left">{running ? label(last) : getJobStateLabel(job.state, t)}</span>
      <span aria-hidden>{rows.length} {open ? '⌄' : '⌃'}</span>
    </button>
    {open && <ol className="max-h-[28dvh] touch-pan-y overflow-y-auto overscroll-contain px-2 pb-2 select-text">
      {rows.slice().reverse().map((row, i) => <li key={rows.length-i} className="flex items-start gap-2 py-1">
        <time className="shrink-0 font-mono">{new Date(row.timestamp).toLocaleTimeString()}</time>
        <span className="break-words min-w-0">{label(row)}</span>
      </li>)}
    </ol>}
  </section>
}
