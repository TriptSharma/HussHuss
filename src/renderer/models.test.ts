import { expect, it } from 'vitest'
import type { CliModels } from '../core/ui-protocol'
import { current, effortFor } from './models'

const opus = { id: 'opus', label: 'Opus', isDefault: true, efforts: ['low', 'high', 'max'] }
const haiku = { id: 'haiku', label: 'Haiku', efforts: [] }
const gpt = { id: 'gpt', label: 'GPT', isDefault: true, efforts: ['low', 'high', 'ultra'], defaultEffort: 'low' }
const clis: CliModels[] = [{ kind: 'claude-code', label: 'Claude Code', models: [opus, haiku] }, { kind: 'codex', label: 'Codex', models: [gpt] }]

it("shows what you picked, or the CLI's defaults", () => {
  expect(current(clis, { kind: 'claude-code' })).toEqual({ kind: 'claude-code', id: 'opus', model: opus, effort: undefined })
  expect(current(clis, { kind: 'codex' })).toEqual({ kind: 'codex', id: 'gpt', model: gpt, effort: 'low' })
  expect(current(clis, { kind: 'claude-code', model: 'haiku', next: { kind: 'codex', model: 'gpt', effort: 'ultra' } })).toEqual({ kind: 'codex', id: 'gpt', model: gpt, effort: 'ultra' })
  // Its CLI signed out, or no longer has the model: still named.
  expect(current([], { kind: 'codex', model: 'gpt', effort: 'low' })).toEqual({ kind: 'codex', id: 'gpt', model: undefined, effort: 'low' })
  expect(current(clis, { kind: 'claude-code', model: 'retired' })).toMatchObject({ id: 'retired', model: undefined })
})

it('keeps the effort you chose where the new model takes it', () => {
  expect(effortFor(gpt, opus, 'high')).toBe('high')
  expect(effortFor(gpt, opus, 'max')).toBe('low')
  expect(effortFor(haiku, opus, 'high')).toBeUndefined()
  expect(effortFor(opus, gpt, 'low')).toBeUndefined() // GPT's default, not your choice
  expect(effortFor(gpt, opus)).toBe('low')
})
