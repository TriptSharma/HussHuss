import { expect, test } from 'vitest'
import type { AgentInfo } from '../preload/api'
import { chatMenu, lastReply } from './commands'
import type { Item } from './transcript'

test("the More menu offers each chat's own actions, and forks cut at the last finished reply (T41)", () => {
  const ids = (agent: Partial<AgentInfo>) => chatMenu(agent as AgentInfo).map((item) => (item ? `${item.id}${item.checked ? '✓' : ''}` : '-'))
  // A main agent with a session branch and a terminal; a writer sub-agent with review on; a reader sub-agent.
  expect(ids({ sessionBranch: 'husshuss/session-1', attachCommand: 'tmux attach' })).toEqual(['merge', 'review', 'ask✓', 'project', '-', 'copy', '-', 'calls'])
  expect(ids({ parent: 'lead', branch: 'husshuss/w-1', review: true })).toEqual(['review✓', 'ask✓', 'discard', '-', 'calls'])
  expect(ids({ parent: 'lead' })).toEqual(['review', 'ask✓', '-', 'calls'])
  // The model calls flag (T61) shows its state.
  expect(chatMenu({} as AgentInfo, [], true).at(-1)).toMatchObject({ id: 'calls', label: 'Show Model Calls', checked: true })
  // The session's tools run without asking, or all but the ones you allowed still ask.
  expect(chatMenu({} as AgentInfo, ['*']).find((item) => item?.id === 'ask')).toMatchObject({ checked: false })
  expect(chatMenu({} as AgentInfo, ['Bash'])[1]).toMatchObject({ label: 'Ask Before Tools Run, Except Bash', checked: true })

  expect(chatMenu({} as AgentInfo, ['*', 'run_command']).some(item => item?.id === 'askShell')).toBe(true)
  expect(chatMenu({} as AgentInfo, ['*']).some(item => item?.id === 'askShell')).toBe(false)

  const text = (key: string, open = false): Item => ({ kind: 'text', key, text: key, open })
  const user: Item = { kind: 'user', key: 'u0', message: { text: 'hi', author: 'user' } }
  const any = () => undefined
  expect(lastReply([user, text('m1'), { kind: 'notice', key: 'n2', text: 'x', error: false }, text('m2', true)], any)).toEqual({ at: text('m1') })
  // A reply that can't be forked (Codex: an interrupted turn) is skipped for an earlier one; with none left, the reason.
  const onlyM1 = (item: Extract<Item, { kind: 'text' }>) => (item.key === 'm1' ? undefined : `not ${item.key}`)
  expect(lastReply([text('m1'), text('m2'), text('m3')], onlyM1)).toEqual({ at: text('m1') })
  expect(lastReply([text('m2'), text('m3')], onlyM1)).toEqual({ why: 'not m3' })
  expect(lastReply([user], any)).toEqual({ why: 'There is no finished reply to fork from yet.' })
})
