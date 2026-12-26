import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import type { AgentInfo } from '../preload/api'
import { ProviderCard } from './ProviderCard'

it('shows installed handoff targets and only offers to stop a live turn', () => {
  const agent: AgentInfo = {
    id: 'agent', name: 'Worker', kind: 'agy', workingDirectory: '/work', capabilities: [], status: 'running',
    providerIssue: { id: 'issue', reason: 'overload', since: 1, alternatives: ['codex'] },
  }
  const render = () => renderToStaticMarkup(createElement(ProviderCard, {
    agent, kindLabel: { agy: 'Antigravity', fake: 'Fake', codex: 'Codex', 'claude-code': 'Claude Code' }, fail() {},
  }))
  const stalled = render()
  expect(stalled).toContain('Switch to Codex')
  expect(stalled).not.toContain('Switch to Claude Code')
  expect(stalled).toContain('HTTP 503')
  expect(stalled).not.toContain('Keep waiting')
  expect(stalled).toContain('Stop turn')
  agent.status = 'idle'
  agent.providerIssue!.reason = 'quota'
  const failed = render()
  expect(failed).toContain('quota limit')
  expect(failed).toContain('Dismiss')
  expect(failed).not.toContain('Stop turn')
  delete agent.providerIssue
  expect(render()).toBe('')
})
