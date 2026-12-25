import { Fragment, type MouseEvent, type ReactNode, useState } from 'react'
import type { AgentKind } from '../core/agent/interface'
import type { AgentInfo } from '../preload/api'
import { rootOf } from './agent-tree'
import { type Column, board, chatTitle, crew, isWriter, projectName, statusWord } from './columns'
import { ProviderCard } from './ProviderCard'
import { RequestCard, allowTool } from './RequestCard'
import { type TeamTab, TeamDrawer } from './TeamDrawer'
import { UpdateItem } from './UpdateItem'
import { heldNames, lastWord, useTeam, who } from './team'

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
  /** Starts another chat in a project folder (T68); undefined while one is starting. */
  newChatIn?: (project: string) => void
  error?: string
  fail: (error: unknown) => void
  /** The session whose team drawer is open (C2), and on which tab. */
  team?: { root: string; tab: TeamTab }
  setTeam: (team?: { root: string; tab: TeamTab }) => void
  flow: (root: string) => void
}

/** The home view (T58): every agent on one board, by what it needs from you. Questions, permissions and merges are answered on their cards. */
export function Board({ agents, kindLabel, open, review, newChat, newChatIn, error, fail, team, setTeam, flow }: BoardProps) {
  const [project, setProject] = useState<string>()
  const [filter, setFilter] = useState('')
  const byID = new Map(agents.map((a) => [a.id, a]))
  const projects = [...new Set(agents.map(projectName))]
  const folder = project && agents.find((a) => projectName(a) === project)?.project
  const q = filter.trim().toLowerCase()
  const shown = agents.filter((a) => {
    const root = rootOf(a, byID)
    if (project && projectName(a) !== project) return false
    return !q || [a.name, chatTitle(root), projectName(a)].some((text) => text.toLowerCase().includes(q))
  })
  const columns = board(shown)
  const teamRoot = team && byID.get(team.root)
  // With a team open, picking a project moves the drawer to that project's newest session.
  const pick = (p?: string) => {
    setProject(p)
    if (!p || !team || !teamRoot || projectName(teamRoot) === p) return
    const newest = agents.filter((a) => !a.parent && projectName(a) === p).at(-1)
    setTeam(newest && { root: newest.id, tab: team.tab })
  }
  const log = useTeam(teamRoot?.id, agents)
  const held = heldNames(log)
  // With a team open, its agents' cards show their latest message, and other sessions' cards fade (C2, without an outline).
  const inTeam = (agent: AgentInfo) => !teamRoot || rootOf(agent, byID) === teamRoot
  const word = (agent: AgentInfo) => {
    const last = teamRoot && inTeam(agent) ? lastWord(log, agent.id) : undefined
    return (
      last && (
        <p className="card-word">
          <span className="muted">
            {last.dir} {who(last.other, byID, held)}
          </span>{' '}
          {last.text}
        </p>
      )
    )
  }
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
        return <Fragment key={agent.id}>
          {agent.providerIssue && (
            <article key={agent.providerIssue.id} className="board-card needs" onClick={openCard(agent.id)}>
              {heading(agent)}
              <p className="card-meta">{where(agent)}</p>
              <ProviderCard agent={agent} kindLabel={kindLabel} fail={fail} />
            </article>
          )}
          {(agent.requests ?? []).map(({ request }) => (
            <article key={`${agent.id}:${request.id}`} className={inTeam(agent) ? 'board-card needs' : 'board-card needs dim'} onClick={openCard(agent.id)}>
              {heading(agent)}
              <p className="card-meta">{where(agent)}</p>
              {word(agent)}
              <RequestCard request={request} respond={(answer) => window.husshuss.respond(agent.id, request.id, answer).catch(fail)} allow={(tool) => allowTool(agents, agent, tool).catch(fail)} />
            </article>
          ))}
        </Fragment>
      case 'review': {
        const pending = agent.pendingMerge!
        return (
          <article key={agent.id} className={inTeam(agent) ? 'board-card' : 'board-card dim'} onClick={openCard(agent.id)}>
            {heading(agent)}
            <p className="card-meta">
              {where(agent)} · into <span className="mono">{pending.into}</span>
            </p>
            {word(agent)}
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
        const crewOf = main ? crew(agent, agents) : undefined
        return (
          <article key={agent.id} className={['board-card', column === 'finished' && agent.status !== 'idle' && 'quiet', !inTeam(agent) && 'dim'].filter(Boolean).join(' ')} onClick={openCard(agent.id)}>
            {heading(agent)}
            <p className="card-meta">
              {where(agent)} · <span className={`status-word ${agent.status}`}>{statusWord(agent, main)}</span>
            </p>
            {!main && agent.branch && <p className="card-meta mono">{agent.branch}</p>}
            {word(agent)}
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
            {crewOf && crewOf.total > 0 && (
              <div className="card-foot">
                <p className="card-meta">
                  {crewOf.total} sub-agent{crewOf.total === 1 ? '' : 's'}
                  {crewOf.working > 0 && ` · ${crewOf.working} working`}
                </p>
                <button type="button" aria-pressed={teamRoot === agent} title="Who in this session told whom what" onClick={() => setTeam(teamRoot === agent ? undefined : { root: agent.id, tab: 'messages' })}>
                  Team
                </button>
              </div>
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
          <button type="button" aria-pressed={!project} onClick={() => pick(undefined)}>
            All projects
          </button>
          {projects.map((p) => (
            <button key={p} type="button" aria-pressed={project === p} onClick={() => pick(project === p ? undefined : p)}>
              {p}
            </button>
          ))}
        </nav>
        <input className="search" type="search" placeholder="Filter" aria-label="Filter agents" value={filter} onChange={(e) => setFilter(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && setFilter('')} />
        {folder && (
          <button type="button" className="new-chat" disabled={!newChatIn} onClick={() => newChatIn?.(folder)}>
            New chat in {project}
          </button>
        )}
        {newChat}
      </header>
      {error && <p className="notice error board-error">{error}</p>}
      {teamRoot && (
        <p className="team-banner">
          <span className="muted">Showing the team of</span> <strong>{chatTitle(teamRoot)}</strong> <span className="muted">· other sessions faded</span>
          <button type="button" onClick={() => setTeam(undefined)}>
            Show all
          </button>
        </p>
      )}
      <div className="board-body">
      <div className="board-columns">
        {COLUMNS.map(({ id, label, empty }) => {
          const list = columns[id]
          const count = id === 'needsYou' ? list.reduce((n, a) => n + (a.requests?.length ?? 0) + Number(!!a.providerIssue), 0) : list.length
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
      {teamRoot && team && (
        <TeamDrawer
          root={teamRoot}
          agents={agents}
          log={log}
          kindLabel={kindLabel}
          tab={team.tab}
          setTab={(tab) => setTeam({ root: teamRoot.id, tab })}
          flow={() => flow(teamRoot.id)}
          open={open}
          close={() => setTeam(undefined)}
          fail={fail}
        />
      )}
      </div>
    </main>
  )
}
