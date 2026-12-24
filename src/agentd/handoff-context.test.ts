import { expect, it } from 'vitest'
import type { Entry } from '../core/ui-protocol'
import { chatContext, handoffContext, historyLimit, historyPage } from './handoff-context'

const task = { task_id: 'a', title: 'Finish launch', notes: 'Retain 14 days' }
const message = (text: string, author: 'user' | 'parent' | 'system' = 'user'): Entry =>
  ({ event: { type: 'userMessage', message: { author, text } }, status: 'idle' })

it('uses full history up to the limit and avoids recursive replay', () => {
  const entries = [message('Launch now'), message('Correction', 'parent')]
  const first = handoffContext(entries, task)
  expect(first.strategy).toBe('D')
  expect(first.text).toContain('Launch now')
  const again = handoffContext([...entries, message(first.text, 'system')], task, undefined, first.estimate)
  expect(again).toEqual(first)
  expect(handoffContext(entries, task, undefined, first.estimate - 1).strategy).toBe('I2')
  expect(historyLimit('0')).toBe(20_000)
  expect(historyLimit('5000')).toBe(5000)
})

it('keeps long history on demand and pages pending corrections without dropping content', () => {
  const entries = [message('Old decision'), message('x'.repeat(82_000) + 'corrected'), message('continue')]
  const result = handoffContext(entries, task, { summary: 'Awaiting signoff', boundary: 1 })
  expect(result.strategy).toBe('I2')
  expect(result.text).toContain('Retain 14 days')
  expect(result.text).toContain('Awaiting signoff')
  expect(result.text).toContain('2 instruction')
  expect(result.text).not.toContain('Old decision')
  expect(result.text.length).toBeLessThan(1000)
  let offset: number | null = 0
  let body = ''
  while (offset !== null) {
    const page = historyPage(entries, 'pending', 1, offset, '')
    body += page.text
    offset = page.next
  }
  expect(body).not.toContain('Old decision')
  expect(body).toContain('corrected')
  expect(body).toContain('continue')
  expect(historyPage(entries, 'all', 1, 0, 'OLD').text).toContain('Old decision')
  expect(handoffContext(entries, task).text).toContain('No checkpoint yet')
})

it("gives a chat's new CLI its history with your message, or the end of a long one", () => {
  expect(chatContext([], 'hello')).toMatchObject({ strategy: 'D', text: 'hello' })
  const short = chatContext([message('Use tabs')], 'go on')
  expect(short.strategy).toBe('D')
  expect(short.text).toMatch(/Use tabs[^]*to answer now:\ngo on$/)
  const long = chatContext([message('Old decision'), message('x'.repeat(82_000)), message('Use tabs')], 'go on')
  expect(long.strategy).toBe('I2')
  expect(long.text).toMatch(/The end of the conversation[^]*Use tabs[^]*handoff_history[^]*go on$/)
  expect(long.text).not.toMatch(/Old decision|xxx/)
})
