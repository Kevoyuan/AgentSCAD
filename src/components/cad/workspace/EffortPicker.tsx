import { useState } from 'react'
import { Gauge, Check } from 'lucide-react'
import { useI18n } from '@/components/i18n-provider'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import type { ReasoningEffort } from '@/lib/reasoning-effort'

const labels = {
  none: 'No reasoning', minimal: 'Minimal effort', low: 'Low effort', medium: 'Medium effort',
  high: 'High effort', xhigh: 'Extra high effort', max: 'Maximum effort',
} as const

export function EffortPicker({ levels, value, onChange }: {
  levels: ReasoningEffort[]
  value?: ReasoningEffort
  onChange: (value?: ReasoningEffort) => void
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const label = (level?: ReasoningEffort) => t(level ? labels[level] : 'Model default')
  const title = `${t('Reasoning effort')} · ${label(value)}`
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button" aria-label={title} title={title}
          className="linear-focus-ring inline-flex h-7 shrink-0 items-center justify-center gap-1 rounded px-1 text-[11px] text-[var(--shell-text-muted)] hover:bg-[var(--shell-hover)] max-[959px]:min-w-11 max-[959px]:h-11">
          <Gauge aria-hidden className="size-3.5" />
          <span>{label(value)}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="end" className="max-h-[var(--radix-popover-content-available-height)] w-44 touch-pan-y overflow-y-auto overscroll-contain bg-[var(--shell-module-solid)] p-1 text-[var(--shell-text)]">
        <div className="px-2 py-1 text-xs text-[var(--shell-text-muted)]">{t('Reasoning effort')}</div>
        {[undefined, ...levels].map(level => (
          <button type="button" key={level ?? 'auto'} aria-pressed={value === level}
            className="linear-focus-ring flex min-h-8 w-full items-center justify-between rounded px-2 text-xs hover:bg-[var(--shell-hover)] max-[959px]:min-h-11"
            onClick={() => { onChange(level); setOpen(false) }}>
            {label(level)}
            {value === level && <Check aria-hidden className="size-3" />}
          </button>
        ))}
      </PopoverContent>
    </Popover>
  )
}
