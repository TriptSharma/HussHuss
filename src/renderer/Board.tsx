import { type MouseEvent, type ReactNode, useState } from 'react'
import type { AgentKind } from '../core/agent/interface'
import type { AgentInfo } from '../preload/api'
import { rootOf } from './agent-tree'
import { type Column, board, chatTitle, crew, isWriter, projectName, statusWord } from './columns'
import { RequestCard } from './RequestCard'

const COLUMNS: { id: Column; label: string; empty: string }[] = [
  { id: 'needsYou', label: 'Needs you', empty: 'No questions or permission requests.' },
  { id: 'working', label: 'Working', empty: 'No agent is at work.' },
  { id: 'review', label: 'Ready to merge', empty: 'No merge waits for your review.' },
  { id: 'finished', label: 'Your turn and done', empty: 'No chats yet. Start one with New chat.' },
]

interface BoardProps {
  agents: AgentInfo[]
  kindLabel: Record<AgentKind, string>
  open: (agent: string) => void
  review: (merge: string) => void
  newChat: ReactNode
  error?: string
  fail: (error: unknown) => void
}

/** The home view (T58): every agent on one board, by what it needs from you. Questions, permissions and merges are answered on their cards. */
export function Board({ agents, kindLabel, open, review, newChat, error, fail }: BoardProps) {
  const [project, setProject] = useState<string>()
  const [filter, setFilter] = useState('')
  const byID = new Map(agents.map((a) => [a.id, a]))
  const projects = [...new Set(agents.map(projectName))]
  const q = filter.trim().toLowerCase()
  const shown = agents.filter((a) => {
    const root = rootOf(a, byID)
    if (project && projectName(a) !== project) return false
    return !q || [a.name, chatTitle(root), projectName(a)].some((text) => text.toLowerCase().includes(q))
  })
  const columns = board(shown)
  // A click anywhere on a card but its controls opens its chat.
  const openCard = (agent: string) => (event: MouseEvent) => {
    if (!(event.target as HTMLElement).closest('button, input, textarea, select, label, a, summary, pre')) open(agent)
  }
  const where = (agent: AgentInfo) => {
    const root = rootOf(agent, byID)
    return root === agent ? projectName(agent) : `${projectName(agent)} · ${chatTitle(root)}`
  }
  const heading = (agent: AgentInfo) => (
    <div className="card-head">
      <button type="button" className="card-title" onClick={() => open(agent.id)}>
        {rootOf(agent, byID) === agent ? chatTitle(agent) : agent.name}
      </button>
      <span className="muted">
        {kindLabel[agent.kind]}
        {agent.parent && (isWriter(agent) ? ' writer' : ' reader')}
      </span>
    </div>
  )
  const card = (column: Column, agent: AgentInfo) => {
    const main = rootOf(agent, byID) === agent
    switch (column) {
      case 'needsYou':
        return (agent.requests ?? []).map(({ request }) => (
          <article key={`${agent.id}:${request.id}`} className="board-card needs" onClick={openCard(agent.id)}>
            {heading(agent)}
            <p className="card-meta">{where(agent)}</p>
            <RequestCard request={request} respond={(answer) => window.husshuss.respond(agent.id, request.id, answer).catch(fail)} />
          </article>
        ))
      case 'review': {
        const pending = agent.pendingMerge!
        return (
          <article key={agent.id} className="board-card" onClick={openCard(agent.id)}>
            {heading(agent)}
            <p className="card-meta">
              {where(agent)} · into <span className="mono">{pending.into}</span>
            </p>
            {pending.report.goal && <p className="card-text">{pending.report.goal}</p>}
            <div className="actions">
              <button type="button" onClick={() => review(pending.id)}>
                Review
              </button>
            </div>
          </article>
        )
      }
      default: {
        const tasks = main ? (agent.tasks ?? []) : []
        const done = tasks.filter((t) => t.status === 'done').length
        const team = main ? crew(agent, agents) : undefined
        return (
          <article key={agent.id} className={column === 'finished' && agent.status !== 'idle' ? 'board-card quiet' : 'board-card'} onClick={openCard(agent.id)}>
            {heading(agent)}
            <p className="card-meta">
              {where(agent)} · <span className={`status-word ${agent.status}`}>{statusWord(agent, main)}</span>
            </p>
            {!main && agent.branch && <p className="card-meta mono">{agent.branch}</p>}
            {tasks.length > 0 && (
              <>
                <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={tasks.length} aria-valuenow={done}>
                  <div style={{ width: `${(done / tasks.length) * 100}%` }} />
                </div>
                <p className="card-meta">
                  Tasks {done} of {tasks.length}
                </p>
              </>
            )}
            {team && team.total > 0 && (
              <p className="card-meta">
                {team.total} sub-agent{team.total === 1 ? '' : 's'}
                {team.working > 0 && ` · ${team.working} working`}
              </p>
            )}
          </article>
        )
      }
    }
  }
  return (
    <main className="board">
      <header className="board-bar">
        <h1>All agents</h1>
        <nav className="pills" aria-label="Projects">
          <button type="button" aria-pressed={!project} onClick={() => setProject(undefined)}>
            All projects
          </button>
          {projects.map((p) => (
            <button key={p} type="button" aria-pressed={project === p} onClick={() => setProject(project === p ? undefined : p)}>
              {p}
            </button>
          ))}
        </nav>
        <input className="search" type="search" placeholder="Filter" aria-label="Filter agents" value={filter} onChange={(e) => setFilter(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && setFilter('')} />
        {newChat}
      </header>
      {error && <p className="notice error board-error">{error}</p>}
      <div className="board-columns">
        {COLUMNS.map(({ id, label, empty }) => {
          const list = columns[id]
          const count = id === 'needsYou' ? list.reduce((n, a) => n + (a.requests?.length ?? 0), 0) : list.length
          return (
            <section key={id} className={`board-column col-${id}`} aria-label={label}>
              <h2>
                <span className="dot" aria-hidden /> {label} <span className="muted">{count}</span>
              </h2>
              {list.length ? list.map((agent) => card(id, agent)) : <p className="muted empty-column">{empty}</p>}
            </section>
          )
        })}
      </div>
    </main>
  )
}
