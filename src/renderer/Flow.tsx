import type { AgentKind } from '../core/agent/interface'
import type { AgentInfo, TeamMessage } from '../preload/api'
import { sessionTree } from './agent-tree'
import { badge, chatTitle, isWriter, projectName } from './columns'
import { clock, heldNames, teamText, who } from './team'
import { spentLine, tokens } from './transcript'

interface FlowProps {
  root: AgentInfo
  agents: AgentInfo[]
  log: TeamMessage[]
  kindLabel: Record<AgentKind, string>
  back: () => void
  messages: () => void
  tasks: () => void
  open: (agent: string) => void
}

const LEGEND = [
  ['task', 'task'],
  ['result', 'result'],
  ['message', 'message'],
  ['you', 'you'],
  ['held', 'held'],
] as const

/** The arrow's colour: yours, asks and answers alike, are one colour. */
const tone = (m: TeamMessage) => (m.kind === 'asks' || m.kind === 'answer' ? 'you' : m.kind)

/**
 * The session flow (T58, C3): you and each agent as a column, and every message as an arrow from sender to receiver,
 * oldest at the top. HussHuss's notes sit on their receiver's line.
 */
export function Flow({ root, agents, log, kindLabel, back, messages, tasks, open }: FlowProps) {
  const byID = new Map(agents.map((a) => [a.id, a]))
  const held = heldNames(log)
  const members = sessionTree(agents, root).map((row) => row.agent)
  const queued = [...held].filter(([id]) => !byID.has(id))
  const columns = ['you', ...members.map((a) => a.id), ...queued.map(([id]) => id)]
  const at = (id: string) => ((columns.indexOf(id) + 0.5) / columns.length) * 100
  const waiting = members.reduce((n, a) => n + (a.requests?.length ?? 0), 0)
  const done = (root.tasks ?? []).filter((t) => t.status === 'done').length
  return (
    <main className="flow">
      <header className="flow-bar">
        <button type="button" onClick={back}>
          ← Board
        </button>
        <div className="heading">
          <h1>{chatTitle(root)}</h1>
          <p className="muted">
            {projectName(root)} · {members.length} agents · {log.length} messages
          </p>
        </div>
        <nav className="pills" aria-label="Views">
          <button type="button" onClick={messages}>
            Messages
          </button>
          <button type="button" aria-pressed>
            Flow
          </button>
          <button type="button" onClick={tasks}>
            Tasks {root.tasks?.length ? `${done}/${root.tasks.length}` : ''}
          </button>
        </nav>
        <ul className="legend" aria-label="Arrow colours">
          {LEGEND.map(([kind, word]) => (
            <li key={kind} className={`flow-${kind}`}>
              <span aria-hidden /> {word}
            </li>
          ))}
        </ul>
      </header>
      <div className="flow-scroll">
        <div className="flow-heads" style={{ gridTemplateColumns: `repeat(${columns.length}, minmax(0, 1fr))` }}>
          <div className="flow-head">
            <strong>You</strong>
            <span className="muted">{waiting ? `${waiting} waiting for you` : 'nothing waiting'}</span>
          </div>
          {members.map((a) => {
            const chip = badge(a, a === root)
            return (
              <button key={a.id} type="button" className={`flow-head ${chip.tone}`} title="Open its chat" onClick={() => open(a.id)}>
                <strong>{a.name}</strong>
                <span className="muted">
                  {kindLabel[a.kind]} · {a === root ? 'main agent' : isWriter(a) ? 'writer' : 'reader'}
                </span>
                <span className={`status-word ${chip.tone}`}>{chip.word}</span>
              </button>
            )
          })}
          {queued.map(([id, name]) => (
            <div key={id} className="flow-head held">
              <strong>{name}</strong>
              <span className="muted">Queued</span>
            </div>
          ))}
        </div>
        <div className="flow-lane">
          {columns.map((id) => (
            <span key={id} className={`lifeline${queued.some(([q]) => q === id) ? ' held' : ''}`} style={{ left: `${at(id)}%` }} aria-hidden />
          ))}
        <ol className="flow-rows" aria-label="Messages, oldest first">
          {log.length === 0 && <li className="muted flow-empty">No messages yet.</li>}
          {log.map((m, i) => {
            const text = teamText(m)
            const from = who(m.from, byID, held)
            const to = who(m.to, byID, held)
            if (m.from === 'husshuss' || !columns.includes(m.from) || !columns.includes(m.to))
              return (
                <li key={i} className="flow-row">
                  <span className="muted time">{clock(m.at)}</span>
                  <span className="flow-note" style={{ left: `${columns.includes(m.to) ? at(m.to) : 50}%` }} title={text}>
                    {from} → {to}: {text}
                  </span>
                </li>
              )
            const [a, b] = [at(m.from), at(m.to)]
            return (
              <li key={i} className={`flow-row flow-${tone(m)}`}>
                <span className="muted time">{clock(m.at)}</span>
                <span className="flow-label" style={{ left: `${Math.min(a, b)}%`, width: `${Math.abs(a - b)}%` }} title={`${from} → ${to}: ${text}${m.spent ? `\n${to} then spent ${spentLine(m.spent).line}` : ''}`}>
                  <span className="flow-text">{text}</span>
                  {m.spent && <span className="flow-spent">· {tokens(m.spent.input)} in · {tokens(m.spent.output)} out</span>}
                </span>
                <span className={`flow-arrow ${b > a ? 'right' : 'left'}`} style={{ left: `${Math.min(a, b)}%`, width: `${Math.abs(a - b)}%` }} aria-label={`${from} to ${to}`} />
              </li>
            )
          })}
        </ol>
        </div>
      </div>
      <footer className="flow-rules">
        <p>
          <strong>No side channels.</strong> A sub-agent messages only its own sub-agents. Siblings can't write to each other; they tell their parent, and it passes
          things on.
        </p>
        <p>
          <strong>Replies go to the sender.</strong> A result comes back to whoever sent the message, and a sub-agent's own sub-agents report to it, not to the main
          agent.
        </p>
        <p>
          <strong>You can step in.</strong> Write to any agent from its chat or the team drawer. Its parent is told you did, with your words quoted.
        </p>
      </footer>
    </main>
  )
}
