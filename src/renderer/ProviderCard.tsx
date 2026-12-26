import { useState } from 'react'
import type { AgentKind } from '../core/agent/interface'
import type { AgentInfo } from '../preload/api'

export function ProviderCard({ agent, kindLabel, fail }: {
  agent: AgentInfo
  kindLabel: Record<AgentKind, string>
  fail: (error: unknown) => void
}) {
  const [busy, setBusy] = useState(false)
  const issue = agent.providerIssue
  if (!issue) return null
  const running = agent.status === 'running' || agent.status === 'waitingInput' || agent.status === 'waitingPermission'
  const choose = (choice: AgentKind | 'dismiss' | 'stop') => {
    setBusy(true)
    void window.husshuss.providerChoice(agent.id, issue.id, choice).catch(fail).finally(() => setBusy(false))
  }
  return (
    <section className="card" aria-label="Provider handoff">
      <strong>{issue.reason === 'quota' ? 'Gemini reported a quota limit' : 'Gemini is overloaded'}</strong>
      <p>
        {issue.reason === 'overload' && 'Gemini returned HTTP 503. '}
        {issue.alternatives.length ? 'Hand off this work to another CLI in the same folder?' : 'No other CLI is available for handoff.'}
      </p>
      <div className="actions">
        {issue.alternatives.map(kind => (
          <button type="button" key={kind} disabled={busy} onClick={() => choose(kind)}>Switch to {kindLabel[kind]}</button>
        ))}
        <button type="button" disabled={busy} onClick={() => choose('dismiss')}>{running && issue.reason !== 'overload' ? 'Keep waiting' : 'Dismiss'}</button>
        {running && <button type="button" disabled={busy} onClick={() => choose('stop')}>Stop turn</button>}
      </div>
    </section>
  )
}
