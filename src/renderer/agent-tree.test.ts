import { expect, test } from 'vitest'
import type { AgentInfo } from '../preload/api'
import { agentTree, conversations, sessionTree } from './agent-tree'

const agent = (id: string, parent?: string) => ({ id, name: id, parent }) as AgentInfo

test('sub-agents sit under their parent, and orphans at the top level', () => {
  const rows = agentTree([agent('a'), agent('b'), agent('a1', 'a'), agent('a1x', 'a1'), agent('b1', 'b'), agent('o', 'gone'), agent('a2', 'a')])
  expect(rows.map((r) => `${r.depth}${r.agent.id}`)).toEqual(['0a', '1a1', '2a1x', '1a2', '0b', '1b1', '0o'])
})

test('nests each fork under the chat it was forked from, or its parent once that is gone', () => {
  const fork = (id: string, from: string, parent?: string) => ({ ...agent(id, parent), forkedFrom: from }) as AgentInfo
  const rows = agentTree([agent('a'), agent('w', 'a'), fork('af', 'a'), fork('wf', 'w', 'a'), fork('gf', 'gone', 'a')])
  expect(rows.map((r) => `${r.depth}${r.agent.id}`)).toEqual(['0a', '1w', '2wf', '1af', '1gf'])
})

test('the sidebar lists conversations, and the top pane the session of the open chat (T37)', () => {
  const fork = (id: string, from: string, parent?: string) => ({ ...agent(id, parent), forkedFrom: from }) as AgentInfo
  const all = [agent('a'), agent('w', 'a'), agent('w1', 'w'), fork('wf', 'w', 'a'), fork('af', 'a'), agent('afw', 'af'), agent('b'), agent('o', 'gone')]
  const rows = (r: { agent: AgentInfo; depth: number }[]) => r.map((row) => `${row.depth}${row.agent.id}`)
  // Main agents, a forked main agent under its original, and an agent whose parent is gone.
  expect(rows(conversations(all))).toEqual(['0a', '1af', '0b', '0o'])
  // From any chat of a session: its main agent, its sub-agents, and a forked sub-agent under its original; not the forked main agent's session.
  for (const id of ['a', 'w1', 'wf']) expect(rows(sessionTree(all, all.find((x) => x.id === id)!))).toEqual(['0a', '1w', '2w1', '2wf'])
  expect(rows(sessionTree(all, all.find((x) => x.id === 'afw')!))).toEqual(['0af', '1afw'])
})
