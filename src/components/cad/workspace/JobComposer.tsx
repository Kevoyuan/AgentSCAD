'use client'

import { useI18n } from '@/components/i18n-provider'

import { useMemo, useState } from 'react'
import {
  Loader2, Sparkles, Tag, Ruler, Hammer, BoxSelect, Gauge, Clock, LayoutTemplate, SlidersHorizontal, Check,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'


import { JobTemplateCards } from '@/components/cad/job-templates'

/* DESIGN.md section 14: focus-visible is the signal accent, never a browser outline.
   `linear-focus-ring` is the shell's one focus ring (a 2px signal halo at 45%). */
const FOCUS = 'linear-focus-ring outline-none'
/* Suggestion chips are controls, not links: one shared recipe keeps the 28px target,
   the 10.5px mono label and the selected treatment identical across the four groups. */
const CHIP_BASE = `inline-flex min-h-7 items-center justify-center rounded-[4px] border px-2 py-1 text-left font-mono text-[11px] leading-4 transition-colors ${FOCUS}`

export function JobComposer({
  newJobText,
  newJobTags,
  isAiEnhancing,
  recentRequests,
  onNewJobTextChange,
  onNewJobTagsChange,
  onAiEnhance,
}: {
  newJobText: string
  newJobTags: string
  isAiEnhancing: boolean
  recentRequests: string[]
  onNewJobTextChange: (text: string) => void
  onNewJobTagsChange: (tags: string) => void
  onAiEnhance: () => void
}) {
  const { t } = useI18n()

  const [activeAssistantTab, setActiveAssistantTab] = useState<'modifiers' | 'templates' | 'recent'>('modifiers')


  const specGroups = useMemo(() => [
    {
      label: t("Dimensions"),
      icon: Ruler,
      values: ['120x80x32mm', '2.5mm walls', '6mm radius', 'M3 posts'],
    },
    {
      label: t("Material"),
      icon: BoxSelect,
      values: ['PLA', 'PETG', 'Aluminum', 'ABS'],
    },
    {
      label: t("Process"),
      icon: Hammer,
      values: ['FDM', 'CNC-ready', 'Laser cut', 'Prototype'],
    },
    {
      label: t("Tolerance"),
      icon: Gauge,
      values: ['0.2mm', 'Snap-fit', 'Inserts', 'Clearance'],
    },
  ], [t])

  /*
   * The chips are toggles, not blind appends: a value already present in the brief
   * paints as selected (signal tint + check), and clicking it again removes it. This
   * keeps the description the single source of truth - there is no second hidden
   * state that can disagree with the text the model will receive.
   */
  const isSpecSelected = (value: string) => {
    const tokens = newJobText.split(',').map(token => token.trim().toLowerCase())
    return tokens.includes(value.toLowerCase())
  }

  const toggleSpec = (value: string) => {
    const tokens = newJobText
      .split(',')
      .map(token => token.trim())
      .filter(Boolean)
    if (tokens.some(token => token.toLowerCase() === value.toLowerCase())) {
      onNewJobTextChange(tokens.filter(token => token.toLowerCase() !== value.toLowerCase()).join(', '))
      return
    }
    onNewJobTextChange(tokens.length ? `${tokens.join(', ')}, ${value}` : value)
  }

  return (
    <div id="brief-options" className="max-h-[min(42dvh,360px)] space-y-2 overflow-auto overscroll-contain p-1">
      <Button variant="ghost" size="sm" onClick={onAiEnhance} disabled={!newJobText.trim() || isAiEnhancing}>
        {isAiEnhancing ? <Loader2 className="animate-spin" /> : <Sparkles />}
        {isAiEnhancing ? t("Refining…") : t("Refine with AI")}
      </Button>
              <div className="rounded-[9px] border border-[color:var(--shell-border)] bg-[var(--shell-well)] p-2.5 space-y-1.5">
                <div className="flex min-h-7 items-center gap-1.5 font-mono text-[10px] font-medium uppercase tracking-[0.16em] text-[var(--shell-text-label)]">
                  <Tag className="h-3 w-3" /> {t("Tags (optional)")}
                </div>
                <Input
                  value={newJobTags}
                  onChange={e => onNewJobTagsChange(e.target.value)}
                  placeholder={t("For example: bracket, prototype, ABS")}
                  aria-label={t("Tags (optional)")}
                  className="shell-field h-8 rounded-[4px] border-[color:var(--shell-border)] bg-[var(--shell-module-solid)] font-mono text-[12px] text-[var(--shell-text)] placeholder:text-[var(--shell-text-muted)] focus:border-[var(--shell-signal)] focus-visible:ring-0"
                />
              </div>

            {/* Progressive Assistance Tabs: Modifiers | Templates | Recent */}
            <div className="rounded-[9px] border border-[color:var(--shell-border)] bg-[var(--shell-well)] overflow-hidden">
              {/* Same segmented language as the density control: a well, and the active
                  segment carries the signal fill (DESIGN.md section 11, the active state). */}
              <div className="flex items-center gap-0.5 border-b border-[color:var(--shell-hairline)] px-2 py-1.5">
                {([
                  { key: 'modifiers' as const, label: t("Refine"), icon: SlidersHorizontal },
                  { key: 'templates' as const, label: t("Templates"), icon: LayoutTemplate },
                  ...(recentRequests.length > 0 ? [{ key: 'recent' as const, label: t("Recent"), icon: Clock }] : []),
                ]).map(({ key, label, icon: Icon }) => (
                  <button
                    key={key}
                    type="button"
                    aria-pressed={activeAssistantTab === key}
                    className={`flex h-7 items-center gap-1 rounded-[4px] border px-2.5 font-mono text-[11px] transition-colors ${FOCUS} ${
                      activeAssistantTab === key
                        /* The selected segment is a tint, not a second solid signal group:
                           Generate is the only filled control on this surface (section 11
                           accent budget; one solid orange group per screen). */
                        ? 'border-[color:color-mix(in_srgb,var(--shell-signal)_55%,transparent)] bg-[color:color-mix(in_srgb,var(--shell-signal)_14%,transparent)] text-[var(--shell-text)]'
                        : 'border-transparent text-[var(--shell-text-muted)] hover:bg-[var(--shell-hover)] hover:text-[var(--shell-text)]'
                    }`}
                    onClick={() => setActiveAssistantTab(key)}
                  >
                    <Icon className="w-3 h-3" />
                    <span>{label}</span>
                  </button>
                ))}
              </div>

              <div className="p-3">
                {activeAssistantTab === 'modifiers' && (
                  <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
                    {specGroups.map(group => {
                      const Icon = group.icon
                      return (
                        <div key={group.label} className="space-y-1.5">
                          <div className="flex min-h-5 items-center gap-1 font-mono text-[10px] font-medium uppercase tracking-[0.14em] text-[var(--shell-text-label)]">
                            <Icon className="h-3 w-3" />
                            <span>{group.label}</span>
                          </div>
                          <div className="flex flex-wrap gap-1">
                            {group.values.map(value => {
                              const selected = isSpecSelected(value)
                              return (
                                <button
                                  key={value}
                                  type="button"
                                  aria-pressed={selected}
                                  onClick={() => toggleSpec(value)}
                                  className={`${CHIP_BASE} gap-1 ${
                                    selected
                                      ? 'border-[color:color-mix(in_srgb,var(--shell-signal)_55%,transparent)] bg-[color:color-mix(in_srgb,var(--shell-signal)_14%,transparent)] text-[var(--shell-text)]'
                                      : 'border-[color:var(--shell-border)] bg-[var(--shell-module-solid)] text-[var(--shell-text-muted)] hover:border-[color:var(--shell-border-strong)] hover:text-[var(--shell-text)]'
                                  }`}
                                >
                                  {selected ? <Check className="h-3 w-3 shrink-0 text-[var(--shell-signal)]" /> : <span aria-hidden="true">+</span>}
                                  <span>{t(value)}</span>
                                </button>
                              )
                            })}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}

                {activeAssistantTab === 'templates' && (
                  <JobTemplateCards onSelect={(template) => onNewJobTextChange(template)} />
                )}

                {activeAssistantTab === 'recent' && recentRequests.length > 0 && (
                  <div className="grid gap-1.5 sm:grid-cols-2">
                    {recentRequests.slice(0, 4).map((req, i) => (
                      <button
                        key={i}
                        type="button"
                        className={`min-h-7 rounded-[4px] border border-[color:var(--shell-border)] bg-[var(--shell-module-solid)] p-2 text-left text-[12px] text-[var(--shell-text-muted)] transition-colors hover:border-[color:var(--shell-border-strong)] hover:text-[var(--shell-text)] ${FOCUS}`}
                        onClick={() => onNewJobTextChange(req)}
                        title={req}
                      >
                        <p className="line-clamp-2">{req}</p>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>

    </div>
  )
}
