import { parseJSON, type Job, type ParameterDef } from './types'
import { builtParameterValues, isInternalParameter, resolveParameterSchema } from './workspace/parameter-schema'

export type Field = Pick<ParameterDef, 'key' | 'unit' | 'kind' | 'numericConstraints' | 'editable'> & { value: number | boolean }
export interface CaseSkill {
  id: string
  source: string
  name: string
  template: string
  fields: Field[]
}

export function extractCase(job: Job): CaseSkill {
  const schema = resolveParameterSchema(job)
  const values = builtParameterValues(job, schema)
  const fields: Field[] = (schema?.parameters ?? []).map(({ key, unit, kind, numericConstraints, editable, min, max, step }) =>
    ({ key, unit, kind, numericConstraints: numericConstraints ?? { min, max, step }, editable, value: values[key] }))
  // Older cases sometimes retained values without a schema.
  for (const [key, value] of Object.entries(parseJSON<Record<string, unknown>>(job.parameterValues, {}) ?? {})) {
    if (isInternalParameter(key) || fields.some(field => field.key === key)) continue
    if (typeof value === 'boolean' || typeof value === 'number') {
      fields.push({ key, value, kind: typeof value, unit: '', editable: true })
    }
  }
  return { id: crypto.randomUUID(), source: job.id, name: job.inputRequest.slice(0, 60), template: job.inputRequest, fields }
}

export function renderSkill(skill: CaseSkill, inputs: Record<string, string>) {
  const used = new Set<string>()
  let error = ''
  const text = skill.template.replace(/\{\{([^{}]+)\}\}/g, (_, key: string) => {
    const field = skill.fields.find(f => f.key === key && f.editable !== false)
    if (!field) { error = key; return '' }
    used.add(key)
    const raw = Object.hasOwn(inputs, key) ? inputs[key].trim() : String(field.value)
    if (typeof field.value === 'boolean') {
      if (!['true', 'false'].includes(raw)) error = key
      return raw
    }
    const n = Number(raw)
    const { min, max, step } = field.numericConstraints ?? {}
    const ticks = step && step > 0 ? (n - (min ?? 0)) / step : 0
    if (!raw || !Number.isFinite(n) || (field.kind === 'integer' && !Number.isInteger(n)) ||
        (min !== undefined && n < min) || (max !== undefined && n > max) ||
        Math.abs(ticks - Math.round(ticks)) > 1e-7) error = key
    return String(n)
  }).trim()
  const valid = skill.template.length <= 5000 && !error && !!skill.name.trim() && !!text && text.length <= 5000 && !/\{\{|\}\}/.test(text)
  return { text, valid, error, used }
}

export function skillMarkdown(skill: CaseSkill) {
  const { used } = renderSkill(skill, {})
  const defaults = skill.fields.filter(f => used.has(f.key)).map(f =>
    '- ' + f.key + ' = ' + f.value + ' ' + f.unit + ' ' + JSON.stringify(f.numericConstraints ?? {}))
  return ['---', 'name: cad-' + skill.id, 'description: ' + JSON.stringify('Use for CAD requests matching ' + skill.name),
    '---', '', '## ' + skill.name, '', 'Confirm dimensions and units. Substitute the placeholders with the requested values or defaults. Follow the CAD generation and validation workflow. Report any checks that were not run.',
    '', ...defaults, '', skill.template, ''].join('\n')
}
