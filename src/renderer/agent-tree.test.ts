import { expect, test } from 'vitest'
import type { AgentInfo } from '../preload/api'
import { agentTree } from './agent-tree'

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
