'use client'

import dynamic from 'next/dynamic'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { useI18n } from '@/components/i18n-provider'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { fetchJob } from './api'
import type { Job } from './types'
import { extractCase, renderSkill, skillMarkdown, type CaseSkill } from './case-skill'

const Viewer = dynamic(() => import('./three-d-viewer').then(m => m.ThreeDViewer), { ssr: false })
const storageKey = 'agentscad.case-skills.v1'
const button = 'linear-focus-ring rounded border border-[var(--shell-border)] px-2 min-h-8 max-[959px]:min-h-11 hover:bg-[var(--shell-hover)] disabled:opacity-40'
const input = 'shell-field min-w-0 rounded border border-[var(--shell-border)] bg-[var(--shell-well)] p-2 focus:border-[var(--shell-signal)]'

function readSkills(): CaseSkill[] {
  const data = JSON.parse(localStorage.getItem(storageKey) ?? '[]')
  if (!Array.isArray(data) || data.some(s => !s || typeof s.name !== 'string' || typeof s.template !== 'string' || !Array.isArray(s.fields))) throw Error()
  return data
}

export function CaseSkillPanel({ source, close, apply }: {
  source: string | null
  close: () => void
  apply: (text: string) => void
}) {
  const { t } = useI18n()
  const [job, setJob] = useState<Job>()
  const [skill, setSkill] = useState<CaseSkill>()
  const [library, setLibrary] = useState<CaseSkill[]>([])
  const [failed, setFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  const [inputs, setInputs] = useState<Record<string, string>>({})
  const editor = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    let active = true
    if (!source) {
      Promise.resolve().then(readSkills).then(list => { if (active) setLibrary(list) }).catch(() => { if (active) setFailed(true) })
    } else {
      fetchJob(source).then(({ job }) => {
        if (!active) return
        if (job.id !== source || job.state !== 'DELIVERED') throw Error()
        setSkill(extractCase(job))
        setJob(job)
      }).catch(() => { if (active) setFailed(true) })
    }
    return () => { active = false }
  }, [source, retry])

  const result = skill && renderSkill(skill, inputs)
  function persist(item: CaseSkill, remove = false) {
    try {
      const remaining = readSkills().filter(s => s.id !== item.id)
      const next = remove ? remaining : [item, ...remaining]
      localStorage.setItem(storageKey, JSON.stringify(next))
      setLibrary(next)
      if (!remove) toast.success(t("Skill saved"))
    } catch { toast.error(t("Browser storage unavailable")) }
  }

  const current = skill && result ? { ...skill, fields: skill.fields.map(f =>
            result.used.has(f.key) && Object.hasOwn(inputs, f.key) ? { ...f, value: typeof f.value === 'boolean' ? inputs[f.key] === 'true' : Number(inputs[f.key]) } : f) } : undefined
  return (
    <Dialog open onOpenChange={open => { if (!open) close() }}>
      <DialogContent data-case-skill aria-describedby={undefined} onCloseAutoFocus={event => event.preventDefault()}
        className="shell-overlay flex max-h-[88dvh] flex-col gap-3 overflow-hidden p-4 text-xs text-[var(--shell-text)] sm:max-w-[620px]">
        <DialogTitle className="text-sm">{source ? t("Case to skill") : t("My skills")}</DialogTitle>
        <div className="min-h-0 space-y-3 overflow-y-auto overscroll-contain px-1 pb-1">
          <p className="text-[var(--shell-text-muted)]">{t("Skills are saved in this browser. Review the brief before generating.")}</p>
          {failed ? <button className={button} onClick={() => { setFailed(false); setRetry(n => n + 1) }}>
            {source ? t("Could not load cases") : t("Browser storage unavailable")} · {t("Retry")}
          </button> : !skill ? source ? <p>{t("Loading...")}</p> : <>
            {!library.length && <p>{t("Open a case to create a skill.")}</p>}
            {library.map(item => <div key={item.id} className="flex items-center gap-2">
              <button className={button + ' flex-1 truncate text-left'} onClick={() => setSkill(item)}>{item.name}</button>
              <button className={button} onClick={() => { if (window.confirm(t("Delete this skill?"))) persist(item, true) }}>{t("Delete")}</button>
            </div>)}
          </> : <>
            {job && <>
              <p>{t("Original geometry · parameter edits only change the brief")}</p>
              {job.stlPath ? <div className="relative h-[min(30dvh,240px)] overflow-hidden rounded"><Viewer job={job} hasStl /></div>
                : job.pngPath ? <img alt={t("Preview")} className="max-h-48 w-full object-contain" src={'/api/jobs/' + job.id + '/artifacts/png'} />
                : <p>{t("No geometry preview available")}</p>}
            </>}
            <label className="grid gap-1">{t("Skill name")}
              <input className={input} maxLength={80} value={skill.name} onChange={e => setSkill({ ...skill, name: e.target.value })} />
            </label>
            <label className="grid gap-1">{t("Select a value in the brief, then insert a parameter.")}
              <textarea ref={editor} className={input} rows={3} maxLength={5000} value={skill.template}
                onChange={e => setSkill({ ...skill, template: e.target.value })} />
            </label>
            {skill.fields.map(field => {
              const key = field.key
              const used = result?.used.has(key)
              const value = Object.hasOwn(inputs, key) ? inputs[key] : String(field.value)
              return <div key={key} className="flex flex-wrap items-center gap-2">
                <span className="min-w-0 flex-1 break-all">{key} · {String(field.value)} {field.unit}</span>
                {used && (typeof field.value === 'boolean'
                  ? <input type="checkbox" aria-label={key} checked={value === 'true'} onChange={e => setInputs({ ...inputs, [key]: String(e.target.checked) })} />
                  : <input aria-label={key} className={input + ' w-24'} type="number" step="any" value={value}
                      onChange={e => setInputs({ ...inputs, [key]: e.target.value })} />)}
                {field.editable !== false && <button className={button} onClick={() => {
                  const el = editor.current!
                  const token = '{{' + key + '}}'
                  const append = el.selectionStart === el.selectionEnd
                  const start = append ? skill.template.length : el.selectionStart
                  const end = append ? start : el.selectionEnd
                  const insert = append ? '\n' + key + '=' + token + (field.unit || '') : token
                  setSkill({ ...skill, template: skill.template.slice(0, start) + insert + skill.template.slice(end) })
                  el.focus()
                  requestAnimationFrame(() => el.setSelectionRange(start + insert.length, start + insert.length))
                }}>{t("Insert")}</button>}
              </div>
            })}
            <p className="whitespace-pre-wrap break-words rounded bg-[var(--shell-well)] p-2" role="status">
              {result?.valid ? t("Preview") + ' · ' + result.text : t("Check the skill name, placeholders and parameter values.") + ' ' + result?.error}
            </p>
          </>}
        </div>
        {skill && result && current && <div className="flex flex-wrap gap-2">
          {!source && <button className={button} onClick={() => { setSkill(undefined); setInputs({}) }}>{t("Back")}</button>}
          <button className={button} disabled={!result.valid} onClick={() => persist(current)}>
            {t("Save skill")}
          </button>
          <button className={button} disabled={!result.valid} onClick={() => {
            const link = document.createElement('a')
            link.href = URL.createObjectURL(new Blob([skillMarkdown(current)], { type: 'text/markdown' }))
            link.download = 'SKILL.md'
            link.click()
            setTimeout(() => URL.revokeObjectURL(link.href), 1000)
          }}>↓ SKILL.md</button>
          <button className={button + ' text-[var(--shell-signal-soft)]'} disabled={!result.valid} onClick={() => apply(result.text)}>{t("Use skill")}</button>
        </div>}
      </DialogContent>
    </Dialog>
  )
}
