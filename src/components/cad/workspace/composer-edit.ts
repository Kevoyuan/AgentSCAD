import type { ParameterDef } from '@/lib/harness/types'
import { constrainNumericInput } from '@/lib/tools/numeric-parameter-input'

const aliases = new Map(Object.entries({
  直径: 'diameter', 高: 'height', 高度: 'height', 长: 'length', 长度: 'length',
  宽: 'width', 宽度: 'width', 半径: 'radius', 厚度: 'thickness', 壁厚: 'wall_thickness',
  外径: 'outer_diameter', 内径: 'inner_diameter', 孔径: 'hole_diameter', 齿数: 'teeth',
}))
const normalize = (s: string) => s.trim().toLowerCase().replace(/[-\s]+/g, '_')

// Require an explicit edit verb or assignment. Never guess from a substring
// such as "diameter" in a part with both inner and outer diameters.
export function composerEdit(text: string, parameters: ParameterDef[]) {
  const request = text.trim().replace(/[。！!]$/, '')
  const match = /^(?:请)?(?:把|将)?(.{1,60}?)(?:修改为|改成|改为|设置为|调到|设为|调整为|=)\s*(-?\d+(?:\.\d+)?)\s*([a-z°%]*|毫米|厘米|度)$/i.exec(request)
    ?? /^(?:set|change|update) (?:the )?(.{1,60}?) to (-?\d+(?:\.\d+)?)\s*([a-z°%]*)$/i.exec(request)
  if (!match || (request.includes('=') && !/^[\p{L}_][\p{L}_0-9]*$/u.test(match[1].trim()))) return null
  const name = normalize(match[1])
  const key = aliases.get(name) ?? name
  const candidates = parameters.filter(p => normalize(p.key) === key || normalize(p.key) === key + '_mm' || normalize(p.label) === name || normalize(p.label) === key)
  const p = candidates[0]
  if (candidates.length !== 1 || !p.editable || typeof p.value !== 'number') return { error: 'Check the parameter name' } as const
  const unit = match[3].toLowerCase().replace('毫米', 'mm').replace('度', '°')
  const value = Number(match[2])
  const limits = p.numericConstraints ?? { min: p.min, max: p.max, step: p.step }
  if ((unit && unit !== p.unit.toLowerCase()) || !Number.isFinite(value)
    || (p.kind === 'integer' && !Number.isSafeInteger(value)) || constrainNumericInput(value, limits) !== value) {
    return { error: 'Check the value and unit' } as const
  }
  return { key: p.key, value, unit: p.unit } as const
}
