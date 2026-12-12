import { expect, test } from 'bun:test'
import { effortMetadata } from '../reasoning-effort'
import { jobEffort, restoreJobEffort, withLlmCallMeter } from '../model-runtime'

test('only explicit effort levels are offered and toggle support is provider-specific', () => {
  const url = 'https://api.deepseek.com'
  expect(effortMetadata(url, { reasoning: true })).toEqual({})
  const reasoning_options = [{ type: 'toggle' }, { type: 'effort', values: ['high', 'low', 'bad', 'high'] }]
  expect(effortMetadata(url, { reasoning_options })).toEqual({ efforts: ['none', 'low', 'high'] })
  expect(effortMetadata('https://api.openai.com/v1', { reasoning_options })).toEqual({ efforts: ['low', 'high'] })
})

test('resumed jobs isolate preferences by execution and exact model id', async () => {
  await Promise.all((['medium', 'high'] as const).map(reasoningEffort => withLlmCallMeter(async () => {
    restoreJobEffort(JSON.stringify([{ event: 'JOB_CREATED', modelId: 'provider:a:x', reasoningEffort }]))
    await Promise.resolve()
    expect(jobEffort('provider:a:x')).toBe(reasoningEffort)
    expect(jobEffort('provider:b:x')).toBeUndefined()
  })))
  expect(jobEffort('provider:a:x')).toBeUndefined()
})
