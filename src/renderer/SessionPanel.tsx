import type { AgentKind } from '../core/agent/interface'
import type { AgentInfo } from '../preload/api'
import { rootOf, sessionTree } from './agent-tree'
import { badge, isWriter, projectName, taskWord } from './columns'
import { RequestCard } from './RequestCard'

interface SessionPanelProps {
  /** The open chat. */
  agent: AgentInfo
  agents: AgentInfo[]
  kindLabel: Record<AgentKind, string>
  select: (agent: string) => void
  review: (merge: string) => void
  merge: () => void
  fail: (error: unknown) => void
}

/**
 * The session panel (T58, option B), beside the chat: what the open chat's session needs from you, its agents,
 * its tasks and its merges waiting for review. The open chat's own requests stay above its composer.
 */
export function SessionPanel({ agent, agents, kindLabel, select, review, merge, fail }: SessionPanelProps) {
  const root = rootOf(agent, new Map(agents.map((a) => [a.id, a])))
  const tree = sessionTree(agents, agent)
  const asking = tree.map((row) => row.agent).filter((a) => a.id !== agent.id && a.requests?.length)
  const merges = tree.map((row) => row.agent).filter((a) => a.pendingMerge)
  const tasks = root.tasks ?? []
  const done = tasks.filter((t) => t.status === 'done').length
  const nameOf = (id?: string) => agents.find((a) => a.id === id)
  return (
    <aside className="session-panel" aria-label="This session">
      <section>
        <h2>This session</h2>
        <p className="muted">
          {projectName(root)}
          {root.sessionBranch && (
            <>
              {' · '}
              <span className="mono">{root.sessionBranch}</span>
            </>
          )}
        </p>
      </section>
      {asking.length > 0 && (
        <section>
          <h2>Needs you · {asking.reduce((n, a) => n + a.requests!.length, 0)}</h2>
          {asking.flatMap((a) =>
            a.requests!.map(({ request }) => (
              <div key={`${a.id}:${request.id}`} className="board-card needs">
                <button type="button" className="card-title" onClick={() => select(a.id)}>
                  {a.name}
                </button>
                <RequestCard request={request} respond={(answer) => window.husshuss.respond(a.id, request.id, answer).catch(fail)} />
              </div>
            )),
          )}
        </section>
      )}
      <section>
        <h2>Agents · {tree.length}</h2>
        <nav className="panel-agents" aria-label="Agents in this session">
          {tree.map(({ agent: a, depth }) => {
            const chip = badge(a, a === root)
            return (
              <button
                key={a.id}
                type="button"
                className={a.id === agent.id ? 'chat-link selected' : 'chat-link'}
                aria-current={a.id === agent.id || undefined}
                style={{ paddingLeft: 8 + depth * 14 }}
                onClick={() => select(a.id)}
              >
                <span className={`dot ${a.requests?.length ? 'waitingInput' : a.status}`} aria-hidden />
                <span className="name">{a.name}</span>
                <span className="muted kind" title={`${kindLabel[a.kind]}${a.parent ? (isWriter(a) ? ' writer' : ' reader') : ''}`}>
                  {/* A sub-agent's CLI shows only when it isn't the lead's. */}
                  {a.parent ? `${a.kind === root.kind ? '' : `${kindLabel[a.kind]} `}${isWriter(a) ? 'writer' : 'reader'}` : kindLabel[a.kind]}
                </span>
                <span className={`chip ${chip.tone}`}>{chip.word}</span>
              </button>
            )
          })}
        </nav>
      </section>
      {tasks.length > 0 && (
        <section>
          <h2>
            Tasks
            <span className="muted">
              {done} of {tasks.length} done
            </span>
          </h2>
          <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={tasks.length} aria-valuenow={done}>
            <div style={{ width: `${(done / tasks.length) * 100}%` }} />
          </div>
          <ul className="panel-tasks">
            {tasks.map((task) => {
              const assignee = nameOf(task.assignee)
              return (
                <li key={task.id} className={`task ${task.status}`} title={task.notes}>
                  <span className="task-status">{taskWord(task, tasks)}</span>
                  <span className="task-title">{task.title}</span>
                  {assignee && assignee.name !== task.title && (
                    <button type="button" className="link muted" onClick={() => select(assignee.id)}>
                      {assignee.name}
                    </button>
                  )}
                </li>
              )
            })}
          </ul>
        </section>
      )}
      {merges.length > 0 && (
        <section>
          <h2>Review · {merges.length}</h2>
          {merges.map((a) => (
            <div key={a.id} className="board-card">
              <div className="card-head">
                <button type="button" className="card-title" onClick={() => select(a.id)}>
                  {a.name}
                </button>
                <button type="button" onClick={() => review(a.pendingMerge!.id)}>
                  Review
                </button>
              </div>
              {a.pendingMerge!.report.goal && <p className="card-text">{a.pendingMerge!.report.goal}</p>}
            </div>
          ))}
        </section>
      )}
      {root.sessionBranch && (
        <button type="button" className="merge-session" title="Merges the session branch into your checkout" onClick={merge}>
          Merge session branch
        </button>
      )}
    </aside>
  )
}
