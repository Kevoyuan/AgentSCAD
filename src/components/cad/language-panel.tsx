'use client'

import { Globe } from 'lucide-react'
import { useI18n } from '@/components/i18n-provider'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { isLocale } from '@/lib/i18n'

const LANGUAGE_NAMES = { en: 'English', 'zh-CN': '简体中文' }
const SHORT_LANGUAGE_NAMES = { en: 'EN', 'zh-CN': '中文' }

export function LanguageSelect({ compact = false }: { compact?: boolean }) {
  const { locale, setLocale, t } = useI18n()

  return (
    <Select value={locale} onValueChange={value => {
      if (isLocale(value)) setLocale(value)
    }}>
      <SelectTrigger
        id={compact ? undefined : 'interface-language'}
        aria-label={compact ? `${t('Interface language')} · ${LANGUAGE_NAMES[locale]}` : undefined}
        aria-describedby={compact ? undefined : 'interface-language-description'}
        title={compact ? t('Interface language') : undefined}
        className={compact
          ? 'linear-focus-ring shrink-0 justify-center gap-1 rounded-[4px] border-transparent px-1.5 text-[10px] text-[var(--shell-text-label)] shadow-none hover:bg-[var(--shell-hover)] data-[size=default]:h-7 max-[959px]:data-[size=default]:h-11 max-[959px]:min-w-11 [&>svg:last-child]:hidden'
          : 'linear-focus-ring data-[size=default]:h-11 w-full rounded-[6px] border-[var(--shell-border)] bg-[var(--shell-well)] px-3 text-[13px] text-[var(--shell-text)] dark:bg-[var(--shell-well)] dark:hover:bg-[var(--shell-hover)]'}
      >
        <SelectValue>
          {compact && <Globe aria-hidden="true" className="size-3.5 shrink-0" />}
          <span lang={locale}>{compact ? SHORT_LANGUAGE_NAMES[locale] : LANGUAGE_NAMES[locale]}</span>
        </SelectValue>
      </SelectTrigger>
      <SelectContent className={`${compact ? '' : 'w-[var(--radix-select-trigger-width)]'} border-[var(--shell-border-strong)] bg-[var(--shell-module-solid)] text-[var(--shell-text)]`}>
        <SelectItem value="en" className="min-h-11"><span lang="en">{LANGUAGE_NAMES.en}</span></SelectItem>
        <SelectItem value="zh-CN" className="min-h-11"><span lang="zh-CN">{LANGUAGE_NAMES['zh-CN']}</span></SelectItem>
      </SelectContent>
    </Select>
  )
}

export function LanguagePanel() {
  const { t } = useI18n()
  return (
    <div className="space-y-3 p-1">
      <div className="space-y-2">
        <label htmlFor="interface-language" className="block font-mono text-[10px] font-medium tracking-[0.12em] text-[var(--shell-text-label)]">
          {t('Interface language')}
        </label>
        <LanguageSelect />
      </div>
      <p id="interface-language-description" className="text-[12px] leading-[1.6] text-[var(--shell-text-muted)]">
        {t('Changes apply immediately and are saved in this browser.')}
      </p>
    </div>
  )
}
