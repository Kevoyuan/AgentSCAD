'use client'

import { useRef, useState } from 'react'
import { Download, Upload } from 'lucide-react'
import { toast } from 'sonner'
import { useI18n } from '@/components/i18n-provider'
import {
  MAX_IMPORT_BYTES,
  importMemorySnapshotText,
  memorySnapshotFileName,
  serializeMemorySnapshot,
} from './memory-transfer'

/*
 * Design memory import and export, inside Settings -> Data.
 *
 * The workspace keeps design references and case skills in this browser's
 * localStorage. Until now there was no way to move them: clearing site data
 * removed them and nothing could load a file written by `memory.export`.
 * These two controls are explicit and separate - export writes a file, import
 * replaces what is in this browser - because "import" silently merging into a
 * copy the user cannot see would be the wrong default for a destructive read.
 *
 * Validation lives in memory-transfer.ts, so the same rules apply to any
 * caller; this component only reads the file, hands over the text and reports
 * what happened.
 */

const CONTROL =
  'linear-focus-ring inline-flex h-7 items-center gap-1.5 rounded-[4px] border border-[var(--shell-border-strong)] bg-[var(--shell-raise)] px-2.5 font-mono text-[11px] tracking-[0.04em] text-[var(--shell-text)] transition-colors hover:bg-[var(--shell-hover)] outline-none max-[959px]:min-h-11'

export function MemoryTransferPanel() {
  const { t } = useI18n()
  const inputRef = useRef<HTMLInputElement>(null)
  const [status, setStatus] = useState('')

  const exportMemory = () => {
    try {
      const blob = new Blob([serializeMemorySnapshot()], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = memorySnapshotFileName()
      document.body.appendChild(anchor)
      anchor.click()
      document.body.removeChild(anchor)
      URL.revokeObjectURL(url)
      setStatus('')
      toast.success(t('Design memory exported'))
    } catch {
      toast.error(t('Design memory could not be exported'))
    }
  }

  const importMemory = async (file: File) => {
    try {
      if (file.size > MAX_IMPORT_BYTES) {
        throw Error(t('The memory file is larger than {0} bytes', { 0: MAX_IMPORT_BYTES }))
      }
      const result = importMemorySnapshotText(await file.text())
      const imported = t('Imported {0} design references and {1} case skills', {
        0: result.designMemory,
        1: result.caseSkills,
      })
      const skipped = result.rejected.length
        ? t('{0} row(s) were not imported', { 0: result.rejected.length })
        : ''
      setStatus(skipped ? `${imported} · ${skipped}` : imported)
      toast.success(imported)
      if (skipped) {
        toast.warning(skipped, { description: result.rejected.slice(0, 3).join('; ') })
      }
    } catch (error) {
      setStatus('')
      toast.error(t('The memory file could not be imported'), {
        description: error instanceof Error ? error.message : undefined,
      })
    }
  }

  return (
    <section className="mt-4" aria-labelledby="design-memory-heading">
      <h3
        id="design-memory-heading"
        className="mb-2 font-mono text-[10px] font-medium uppercase tracking-[0.14em] text-[var(--shell-text-label)]"
      >
        {t('Design memory')}
      </h3>
      <div className="rounded-[6px] border border-[color:var(--shell-hairline)] bg-[var(--shell-well)] px-3 py-3">
        <p className="font-mono text-[12px] leading-[1.6] text-[var(--shell-text-muted)]">
          {t('Design references and case skills saved in this browser, as one JSON file. Nothing is uploaded anywhere — the file is written straight to your downloads.')}
        </p>
        <p className="mt-2 font-mono text-[12px] leading-[1.6] text-[var(--shell-text-muted)]">
          {t('Importing replaces the design references and case skills in this browser with the file you choose. Export first if you want to keep what is here.')}
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button type="button" onClick={exportMemory} className={CONTROL}>
            <Download aria-hidden="true" strokeWidth={1.5} className="h-[13px] w-[13px]" />
            {t('Export design memory')}
          </button>
          <button type="button" onClick={() => inputRef.current?.click()} className={CONTROL}>
            <Upload aria-hidden="true" strokeWidth={1.5} className="h-[13px] w-[13px]" />
            {t('Import design memory')}
          </button>
          <input
            ref={inputRef}
            type="file"
            accept="application/json,.json"
            aria-label={t('Choose a memory file')}
            className="sr-only"
            onChange={(event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (file) void importMemory(file)
            }}
          />
        </div>
        {status && (
          <p role="status" className="mt-2 text-[11px] text-[var(--shell-text-muted)]">
            {status}
          </p>
        )}
      </div>
    </section>
  )
}
