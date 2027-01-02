import { expect, it } from 'vitest'
import { toolPhrase } from './tool-phrase'

const call = (name: string, input: object, summary = '') => ({ id: 'c', name, summary, inputJSON: JSON.stringify(input) }) as Parameters<typeof toolPhrase>[0]

it("phrases Antigravity's tools", () => {
  expect(toolPhrase(call('read_file', {}, 'a.ts'))).toEqual({ text: 'Read', detail: 'a.ts' })
  expect(toolPhrase(call('write_file', {}, 'b.ts'))).toEqual({ text: 'Wrote', detail: 'b.ts' })
  expect(toolPhrase(call('search_web', { query: 'x' }))).toEqual({ text: 'Searched the web for', detail: 'x' })
  expect(toolPhrase(call('husshuss.run_command', { command: 'ls' }))).toEqual({ text: 'Shell', detail: 'ls' })
  expect(toolPhrase(call('husshuss.github', { action: 'merge_pull_request', number: 4 }))).toEqual({ text: 'GitHub', detail: 'merge pull request #4' })
})
