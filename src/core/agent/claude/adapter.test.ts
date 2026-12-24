import { expect, it } from 'vitest'
import { modelsIn } from './adapter'

const opus = { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5', description: 'everyday', supportedEffortLevels: ['low', 'max'] }
const old = { value: 'claude-haiku-4-5', resolvedModel: 'claude-haiku-4-5', displayName: 'Haiku 4.5' }
const standsFor = (resolvedModel?: string) => ({ value: 'default', resolvedModel, displayName: 'Default (recommended)' })

it("lists Claude Code's models with its default marked, and none when signed out", () => {
  const listed = [
    { id: 'opus', label: 'Opus 5.5', note: 'everyday', efforts: ['low', 'max'], isDefault: true },
    { id: 'claude-haiku-4-5', label: 'Haiku 4.5', note: undefined, efforts: [] },
  ]
  expect(modelsIn({ account: {}, models: [standsFor('claude-opus-5-5'), opus, old] })).toEqual(listed)
  // A default that isn't listed by name stays as an entry of its own.
  expect(modelsIn({ models: [standsFor('claude-next'), old] }).map((m) => [m.id, m.isDefault])).toEqual([['default', true], ['claude-haiku-4-5', undefined]])
  expect(modelsIn({ models: [standsFor(), { ...old, resolvedModel: undefined }] }).map((m) => m.isDefault)).toEqual([true, undefined])
  expect(modelsIn({ account: { tokenSource: 'none' }, models: [standsFor('claude-opus-5-5'), opus] })).toEqual([])
})
