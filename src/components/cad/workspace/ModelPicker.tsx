'use client'

import * as React from 'react'
import { Check, ChevronDown, Cpu, Settings2 } from 'lucide-react'

import { useI18n } from '@/components/i18n-provider'
import type { Translator } from '@/lib/i18n'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import type { ModelInfo } from '@/components/cad/api'

/*
 * Model engine picker for the composer, per DESIGN.md sections 5 and 8.
 *
 * Section 8 says the model "defaults to the last healthy configured model", and
 * section 5 says the composer owns the primary action. Until now the engine could
 * only be chosen inside the New-part dialog, so once the inline composer started
 * creating parts directly there was no way to see or change the engine without
 * opening Settings - the choice silently fell back to a server default.
 *
 * This is a chip, not a second filled control: it sits inside the field as quiet
 * mono text, and the only filled thing on the surface is still the circular
 * action. The popover borrows the ViewCube menu's surface recipe so there is one
 * floating-panel look rather than two.
 */

/** "DeepSeek V4 Flash" from provider "DeepSeek" is just "V4 Flash" at 10px. */
function shortLabel(model: ModelInfo | undefined): string {
  if (!model) return ''
  const name = model.name.trim()
  const provider = (model.providerName || '').trim()
  if (provider && name.toLowerCase().startsWith(provider.toLowerCase())) {
    const rest = name.slice(provider.length).trim()
    if (rest) return rest
  }
  return name
}

/**
 * Where a model came from, for the case where two entries share a name.
 *
 * `/api/models` merges saved providers with environment-configured ones, so a
 * DEEPSEEK_API_KEY in the environment plus a DeepSeek key saved in Settings yields
 * two rows both reading "DeepSeek V4 Flash / DeepSeek". Picking between them is a
 * real choice - they can bill different keys - so the rows have to be tellable
 * apart. The distinction is only shown when a name actually collides, because on
 * the ordinary single-provider install the extra word is noise.
 */
function sourceOf(model: ModelInfo, t: Translator): string {
  return model.id.startsWith('provider:env-') ? t('From environment') : t('Saved in Settings')
}

/**
 * How an engine is named on screen, in one place.
 *
 * The composer chip and the part's provenance line have to agree, or the same
 * engine reads as two different things in two corners of the screen.
 *
 * An id whose model is no longer configured has NO name. The old fallback peeled
 * the last segment off the id and printed it, so a part built by
 * `provider:<uuid>:deepseek-v4-flash` showed the literal string
 * `deepseek-v4-flash` next to it - an internal identifier in the middle of the
 * workspace, which DESIGN.md section 26 forbids ("No rule id, engine name, file
 * path or compile time is visible anywhere in the UI"). A removed provider is
 * exactly the case where the id is most tempting to print and least meaningful
 * to the person reading it.
 *
 * So: unknown means unknown. The composer chip falls back to "Choose model" and
 * the part's provenance line is simply not drawn. The internal id stays in the
 * 源码 / 记录 detail sheet, where it is evidence rather than chrome.
 */
export function engineLabel(models: ModelInfo[], modelId: string | null | undefined): { label: string; full: string } | null {
  if (!modelId) return null
  const model = models.find(candidate => candidate.id === modelId)
  if (!model) return null
  return { label: shortLabel(model), full: `${model.name} · ${model.providerName}` }
}

/**
 * The rows the popover lists, with the second line already decided.
 *
 * Pure and exported so the collision rule is testable without a DOM: the popover
 * body only exists while it is open, so markup assertions can never see it.
 */
export function modelOptions(models: ModelInfo[], t: Translator): Array<{ model: ModelInfo; subtitle: string }> {
  const nameCounts = new Map<string, number>()
  for (const model of models) nameCounts.set(model.name, (nameCounts.get(model.name) ?? 0) + 1)
  return models.map(model => ({
    model,
    subtitle: (nameCounts.get(model.name) ?? 0) > 1
      ? `${model.providerName} · ${sourceOf(model, t)}`
      : model.providerName,
  }))
}

// Pick one current version per family before filling the remaining slots with
// alternatives. Keep the full connection-qualified ID for billing and selection.
const primaryFamilies = [
  /^gpt-\d+(?:\.\d+)?(?:-astra)?$/,
  /^claude-sonnet-\d+(?:[.-]\d+)?$/,
  /^gemini-\d+(?:\.\d+)?-(?:neon|pro)$/,
  /^deepseek-(?:v[\d.]+-)?pro$/,
  /^kimi-k[\d.]+(?:-pro)?$/,
  /^qwen[\d.]+-max$/,
  /^glm-[\d.]+$/,
  /^mimo-v[\d.]+-pro$/,
  /^minimax-m[\d.]+$/,
  /^mistral-large-(?:latest|\d+)$/,
]
const alternateFamilies = [
  /^gpt-[\d.]+-sol$/, /^gpt-[\d.]+-terra$/, /^gpt-[\d.]+-luna$/, /^gpt-[\d.]+-mini$/,
  /^claude-opus-\d+(?:[.-]\d+)?$/, /^claude-haiku-\d+(?:[.-]\d+)?$/,
  /^gemini-[\d.]+-flash$/, /^gemini-[\d.]+-hydrogen$/, /^gemini-[\d.]+-carbon$/,
  /^deepseek-(?:v[\d.]+-)?flash$/, /^glm-[\d.]+-flash$/, /^mimo-v[\d.]+-flash$/,
  /^minimax-m[\d.]+-flash$/, /^mistral-small-latest$/, /^qwen[\d.]+-plus$/,
]
const versionOrder = new Intl.Collator('en', { numeric: true })

export function recommendedModelIds(models: ModelInfo[]) {
  const candidates = models.filter(model => !model.availability).map(model => ({
    id: model.id,
    name: model.id.replace(/^provider:[^:]+:/, '').split('/').pop()!.toLowerCase(),
  }))
  const picks = new Set<string>()
  for (const family of [...primaryFamilies, ...alternateFamilies]) {
    const matches = candidates.filter(candidate => family.test(candidate.name))
    matches.sort((a, b) => versionOrder.compare(b.name, a.name))
    if (matches.length) picks.add(matches[0].id)
    if (picks.size === 6) break
  }
  return picks
}

export const ModelPicker = React.memo(function ModelPicker({
  models,
  value,
  isLoading,
  loadFailed,
  onRefresh,
  fieldLabel,
  partSelected = false,
  onChange,
  onManage,
}: {
  models: ModelInfo[]
  value: string
  isLoading?: boolean
  loadFailed?: boolean
  onRefresh?: () => void
  fieldLabel?: string
  /** A part is open, so the field describes a change rather than a new brief. */
  partSelected?: boolean
  onChange: (modelId: string) => void
  onManage?: () => void
}) {
  const { t } = useI18n()
  const [open, setOpen] = React.useState(false)
  const [query, setQuery] = React.useState('')
  const listRef = React.useRef<HTMLDivElement>(null)
  const searchRef = React.useRef<HTMLInputElement>(null)
  const options = modelOptions(models, t)
  const search = query.trim().toLowerCase()
  const picks = React.useMemo(() => recommendedModelIds(models), [models])
  const recommended = [...picks].flatMap(id => options.filter(option => option.model.id === id))
  const visibleOptions = search ? options.filter(({ model, subtitle }) =>
    `${model.name} ${subtitle} ${model.id.startsWith('provider:') ? model.id.split(':').slice(2).join(':') : model.id}`.toLowerCase().includes(search),
  ) : [...recommended, ...options.filter(option => !picks.has(option.model.id))]
  const current = options.find(option => option.model.id === value)
  const label = shortLabel(current?.model) || (isLoading ? t('Loading...') : t('Choose model'))
  const subtitle = current?.subtitle ?? ''

  /*
   * The chip always answers "what will the next build use", never "what built this
   * part" - that second question belongs to the part, and the header shows it. With
   * a part open the placeholder already says "Describe a change", so the chip has to
   * say "next" out loud or it reads as this part's engine.
   */
  const description = current
    ? partSelected
      ? t('Next build: {0}', { 0: current.model.name })
      : t('Model engine: {0}', { 0: current.model.name })
    : t('Choose a model engine')
  const tooltip = current
    ? partSelected
      ? t('Next build uses {0}', { 0: `${current.model.name} · ${subtitle}` })
      : `${current.model.name} · ${subtitle}`
    : t('Choose a model engine')

  return (
    // A settings Sheet locks scrolling outside its DOM subtree. The portaled
    // list needs its own modal scroll scope while the Sheet is open.
    <Popover modal={Boolean(fieldLabel)} open={open} onOpenChange={value => {
      if (value) setQuery('')
      setOpen(value)
    }}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid={fieldLabel ? undefined : "model-picker"}
          data-configured={Boolean(current)}
          aria-label={fieldLabel || description}
          aria-haspopup="dialog"
          aria-expanded={open}
          title={tooltip}
          className={fieldLabel ? "linear-focus-ring flex min-h-9 w-full min-w-0 items-center gap-2 rounded-[4px] border border-[var(--shell-border)] bg-[var(--shell-module-solid)] px-2 text-left text-[13px] text-[var(--shell-text)] hover:bg-[var(--shell-hover)] max-[959px]:min-h-11" : "linear-focus-ring inline-flex h-7 shrink-0 items-center gap-1 rounded-[4px] border border-transparent px-1.5 font-mono text-[10px] text-[var(--shell-text-muted)] transition-colors hover:border-[var(--shell-border)] hover:bg-[var(--shell-hover)] hover:text-[var(--shell-text)] max-[959px]:h-11 max-[959px]:min-w-11 max-[959px]:justify-center max-[959px]:px-0 max-[959px]:data-[configured=true]:min-w-0 max-[959px]:data-[configured=true]:shrink"}
        >
          <Cpu aria-hidden="true" className="h-3 w-3 shrink-0 opacity-70" />
          <span className={fieldLabel ? "min-w-0 flex-1 truncate" : current ? "max-w-[104px] truncate" : "hidden max-w-[104px] truncate min-[960px]:inline"}>{fieldLabel && current ? current.model.name : label}</span>
          <ChevronDown aria-hidden="true" className={fieldLabel ? "size-3.5 shrink-0 opacity-70" : "hidden h-2.5 w-2.5 shrink-0 opacity-60 min-[960px]:block"} />
        </button>
      </PopoverTrigger>

      <PopoverContent
        align={fieldLabel ? "start" : "end"}
        side={fieldLabel ? "bottom" : "top"}
        sideOffset={8}
        onOpenAutoFocus={event => {
          if (!window.matchMedia('(pointer: coarse)').matches) return
          const option = listRef.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]')
            ?? listRef.current?.querySelector<HTMLButtonElement>('[role="option"]')
          if (option) {
            event.preventDefault()
            option.focus()
          }
        }}
        className="flex max-h-[var(--radix-popover-content-available-height)] flex-col w-[268px] max-w-[calc(100vw-16px)] rounded-[9px] border border-[var(--shell-border-strong)] p-1.5 backdrop-blur-xl"
        style={{ background: 'var(--shell-module-solid)', boxShadow: 'var(--shell-shadow)' }}
      >
        <p className="px-1.5 pb-1 pt-0.5 font-mono text-[10px] uppercase tracking-[0.14em] text-[var(--shell-text-dim)]">
          {fieldLabel || t('Model engine')}
        </p>

        {(models.length > 9 || (fieldLabel && models.length > 1)) && (
          <input
            ref={searchRef}
            type="search"
            aria-label={t('Search models')}
            placeholder={t('Search models')}
            value={query}
            onChange={event => setQuery(event.target.value)}
            onKeyDown={event => {
              if (event.key !== 'ArrowDown') return
              event.preventDefault()
              listRef.current?.querySelector<HTMLButtonElement>('[role="option"]')?.focus()
            }}
            className="linear-focus-ring my-1 w-full rounded-[4px] border border-[var(--shell-border)] bg-[var(--shell-well)] px-2 py-1.5 text-[13px] text-[var(--shell-text)] max-[959px]:text-[16px]"
          />
        )}

        {loadFailed && (
          <div className="flex items-center justify-between gap-2 px-1.5 py-2 text-[11px] text-[var(--shell-text-muted)]">
            <p role="status">{t('Could not load models. Try refreshing.')}</p>
            {onRefresh && <button type="button" className="linear-focus-ring shrink-0 underline" onClick={onRefresh}>{t('Retry')}</button>}
          </div>
        )}

        {visibleOptions.length === 0 ? (
          <p className="px-1.5 py-2 text-[11px] leading-4 text-[var(--shell-text-muted)]">
            {isLoading ? t('Loading...') : search ? t('No matching models') : !loadFailed && t('No model configured')}
          </p>
        ) : (
          <div
            ref={listRef}
            role="listbox"
            aria-label={fieldLabel || t('Model engine')}
            className="min-h-0 max-h-[min(248px,38dvh)] touch-pan-y overflow-y-auto overscroll-contain"
            onKeyDown={event => {
              if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
              const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]'))
              const index = rows.indexOf(document.activeElement as HTMLButtonElement)
              event.preventDefault()
              if (event.key === 'ArrowUp' && index === 0 && searchRef.current) {
                searchRef.current.focus()
                return
              }
              const next = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1
                : Math.max(0, Math.min(rows.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))
              rows[next]?.focus()
            }}
          >
            {visibleOptions.map(({ model, subtitle: sub }, index) => {
              const showHeading = !search && recommended.length > 0 && (index === 0 || index === recommended.length)
              const selected = model.id === value
              return (
                <React.Fragment key={model.id}>
                  {showHeading && (
                    <div role="presentation" className="px-2 py-1 text-[11px] font-medium text-[var(--shell-signal-soft)]">
                      {index === 0 ? t('Recommended') : t('Other models')}
                    </div>
                  )}
                  <button
                    type="button"
                    role="option"
                    aria-selected={selected}
                    onClick={() => {
                      onChange(model.id)
                      setOpen(false)
                    }}
                    className={`linear-focus-ring flex w-full items-start gap-1.5 rounded-[4px] px-1.5 py-1 text-left transition-colors max-[959px]:min-h-11 ${
                      selected
                        ? 'bg-[var(--shell-well)] text-[var(--shell-text)]'
                        : 'text-[var(--shell-text-muted)] hover:bg-[var(--shell-hover)] hover:text-[var(--shell-text)]'
                    }`}
                  >
                    <Check
                      aria-hidden="true"
                      className={`mt-[3px] h-2.5 w-2.5 shrink-0 ${selected ? 'opacity-100' : 'opacity-0'}`}
                    />
                    <span className="min-w-0">
                      <span className="block truncate text-[12px] leading-4">{model.name}</span>
                      <span className="block truncate font-mono text-[10px] leading-[1.4] text-[var(--shell-text-dim)]">
                        {fieldLabel ? model.id : sub}
                        {!!model.efforts?.length && ` · ${t('Reasoning effort')} ×${model.efforts.length}`}
                        {model.availability === 'deprecated' && ` · ${t('Deprecated')}`}
                        {model.availability === 'not-listed' && ` · ${t('Not in provider directory')}`}
                      </span>
                    </span>
                  </button>
                </React.Fragment>
              )
            })}
          </div>
        )}

        {onManage && <>
          <div className="my-1 h-px bg-[var(--shell-hairline)]" />
          <button
            type="button"
            onClick={() => {
              setOpen(false)
              onManage()
            }}
            className="flex w-full items-center gap-1.5 rounded-[4px] px-1.5 py-1 text-left text-[11px] text-[var(--shell-text-muted)] transition-colors hover:bg-[var(--shell-hover)] hover:text-[var(--shell-text)]"
          >
            <Settings2 aria-hidden="true" className="h-3 w-3 shrink-0 opacity-70" />
            {t('Manage providers…')}
          </button>
        </>}
      </PopoverContent>
    </Popover>
  )
})
