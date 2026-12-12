import { expect, test } from 'bun:test'
import { extractCase, renderSkill, skillMarkdown, type CaseSkill } from '../case-skill'
import type { Job } from '../types'

const skill: CaseSkill = {
  id: 'test', source: 'source', name: 'Plate', template: 'Width {{width}} mm, holes {{holes}}',
  fields: [
    { key: 'width', unit: 'mm', value: 45, kind: 'integer', editable: true, numericConstraints: { min: 5, max: 95, step: 5 } },
    { key: 'holes', unit: '', value: false, kind: 'boolean', editable: true },
  ],
}

test('case skill binds values without changing saved defaults', () => {
  expect(renderSkill(skill, { width: '50', holes: 'true' }).text).toBe('Width 50 mm, holes true')
  expect(renderSkill(skill, {}).text).toBe('Width 45 mm, holes false')
  expect(skillMarkdown(skill)).toContain('width = 45 mm')
  expect(skillMarkdown(skill)).toContain(skill.template)
})

test('invalid inputs and unknown bindings block reuse', () => {
  for (const width of ['', 'NaN', '1', '45.1', '46', '100']) expect(renderSkill(skill, { width }).valid).toBe(false)
  expect(renderSkill(skill, { holes: 'yes' }).valid).toBe(false)
  for (const template of ['{{unknown}}', '{{width', '', 'a'.repeat(5001)]) {
    expect(renderSkill({ ...skill, template }, {}).valid).toBe(false)
  }
})

test('extraction retains current values and omits engine settings', () => {
  const extracted = extractCase({ id: 'a', inputRequest: 'plate', parameterValues: '{"width":51,"$fn":10}',
    parameterSchema: JSON.stringify(skill.fields), scadSource: null } as Job)
  expect(extracted.fields.map(f => f.value)).toEqual([51, false])
})
