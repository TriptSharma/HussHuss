import { useState } from 'react'
import type { AgentKind } from '../core/agent/interface'
import type { AgentInfo, TeamMessage } from '../preload/api'
import { sessionTree } from './agent-tree'
import { badge, chatTitle, projectName } from './columns'
import { TaskRows } from './SessionPanel'
import { clock, filters, foldAnswers, heldNames, matches, tag, talks, teamText, who } from './team'
import { spentLine } from './transcript'

export type TeamTab = 'messages' | 'tasks'

interface TeamDrawerProps {
  root: AgentInfo
  agents: AgentInfo[]
  log: TeamMessage[]
  kindLabel: Record<AgentKind, string>
  tab: TeamTab
  setTab: (tab: TeamTab) => void
  flow: () => void
  open: (agent: string) => void
  close: () => void
  fail: (error: unknown) => void
}

/**
 * The team drawer (T58, C2): who in a session told whom what, beside the board. Sub-agents talk only to the agent
 * that started them, so the lead passes things between them; you can write to any of them from here.
 */
export function TeamDrawer({ root, agents, log, kindLabel, tab, setTab, flow, open, close, fail }: TeamDrawerProps) {
  const byID = new Map(agents.map((a) => [a.id, a]))
  const held = heldNames(log)
  const tree = sessionTree(agents, root)
  const tasks = root.tasks ?? []
  const [filter, setFilter] = useState('all')
  const rows = foldAnswers(log)
  const shown = rows.filter((m) => matches(filter, m))
  const firstToRoot = log.find((m) => m.kind === 'you' && m.to === root.id)
  const queued = [...held].filter(([id]) => !byID.has(id))
  const label = (id: string) => (id.includes('|') ? id.split('|').map((end) => who(end, byID, held)).join(' ⇄ ') : id === 'all' ? 'All' : who(id, byID, held))
  return (
    <aside className="team-drawer" aria-label={`The team of ${chatTitle(root)}`}>
      <header className="team-head">
        <div>
          <h2>{chatTitle(root)}</h2>
          <p className="muted">
            {projectName(root)}
            {root.sessionBranch && (
              <>
                {' · '}
                <span className="mono">{root.sessionBranch}</span>
              </>
            )}
          </p>
        </div>
        <button type="button" aria-label="Close" title="Close" onClick={close}>
          ✕
        </button>
      </header>
      <nav className="pills team-tabs" aria-label="Views">
        <button type="button" aria-pressed={tab === 'messages'} onClick={() => setTab('messages')}>
          Messages
        </button>
        <button type="button" onClick={flow}>
          Flow
        </button>
        <button type="button" aria-pressed={tab === 'tasks'} onClick={() => setTab('tasks')}>
          Tasks {tasks.length > 0 && `${tasks.filter((t) => t.status === 'done').length}/${tasks.length}`}
        </button>
      </nav>
      {tab === 'tasks' ? (
        <section className="team-body">{tasks.length ? <TaskRows tasks={tasks} agents={agents} select={open} /> : <p className="muted">No task list in this session.</p>}</section>
      ) : (
        <>
          <section className="team-members" aria-label="Who talks to whom">
            <div className="member" style={{ paddingLeft: 0 }}>
              <span className="who you">You</span>
              <span className="muted">⇄ {talks(log, 'you', root.id)}</span>
            </div>
            {tree.map(({ agent: a, depth }) => {
              const chip = badge(a, a === root)
              return (
                <div key={a.id} className="member" style={{ paddingLeft: 12 + depth * 18 }}>
                  {a.parent && <span className="muted">⇅ {talks(log, a.id, a.parent)}</span>}
                  <button type="button" className="who" title={`${kindLabel[a.kind]} · open its chat`} onClick={() => open(a.id)}>
                    <span className={`dot ${a.requests?.length ? 'waitingInput' : a.status}`} aria-hidden />
                    {a.name}
                  </button>
                  <span className={`status-word ${chip.tone}`}>{chip.word}</span>
                </div>
              )
            })}
            {queued.map(([id, name]) => (
              <div key={id} className="member" style={{ paddingLeft: 30 }}>
                <span className="who held">{name}</span>
                <span className="muted">held until merges land</span>
              </div>
            ))}
          </section>
          <nav className="pills team-filters" aria-label="Filter messages">
            {filters(rows).map((f) => (
              <button key={f.id} type="button" aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>
                {label(f.id)} <span className="muted">{f.count}</span>
              </button>
            ))}
          </nav>
          <ol className="team-log" aria-label="Messages">
            {shown.length === 0 && <li className="muted">No messages yet.</li>}
            {shown.map((m, i) => {
              const t = tag(m, root.id, m === firstToRoot)
              const waiting = m.kind === 'asks' && !m.answer && byID.get(m.from)?.requests?.length
              return (
                <li key={`${m.at}:${i}`} className="team-message">
                  <span className="muted time">{clock(m.at)}</span>
                  <div>
                    <p className="ends">
                      <strong>{who(m.from, byID, held)}</strong> → <strong>{who(m.to, byID, held)}</strong> <span className={`tag tag-${t.tone}`}>{t.word}</span>
                    </p>
                    <p className="words">
                      {teamText(m)}
                      {waiting ? (
                        <>
                          {' '}
                          <button type="button" className="link" onClick={() => open(m.from)}>
                            Answer it
                          </button>
                        </>
                      ) : null}
                    </p>
                    {m.spent && (
                      <p className="muted spent-line" title={spentLine(m.spent).detail}>
                        {who(m.to, byID, held)} then spent {spentLine(m.spent).line}
                      </p>
                    )}
                  </div>
                </li>
              )
            })}
            {(filter === 'all' || filter === 'you') &&
              tree.flatMap(({ agent: a }) =>
                (a.queued ?? []).map((text, i) => (
                  <li key={`queued:${a.id}:${i}`} className="team-message">
                    <span className="muted time">now</span>
                    <div>
                      <p className="ends">
                        <strong>You</strong> → <strong>{a.name}</strong> <span className="tag tag-you">{a.status === 'done' || a.status === 'failed' ? 'not delivered' : 'queued'}</span>
                      </p>
                      <p className="words">{text}</p>
                    </div>
                  </li>
                )),
              )}
          </ol>
          <TeamComposer root={root} agents={tree.map((row) => row.agent)} fail={fail} />
        </>
      )}
    </aside>
  )
}

/** Writes to any agent of the session. A sub-agent's reply still goes to its parent, which is told you wrote. */
function TeamComposer({ root, agents, fail }: { root: AgentInfo; agents: AgentInfo[]; fail: (error: unknown) => void }) {
  const [to, setTo] = useState(root.id)
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const target = agents.find((a) => a.id === to) ?? root
  const send = () => {
    if (!text.trim() || sending) return
    setSending(true)
    window.husshuss
      .send(target.id, text)
      .then(() => setText(''), fail)
      .finally(() => setSending(false))
  }
  return (
    <footer className="team-foot">
      <p className="muted">
        Sub-agents talk only to the agent that started them, so {root.name} passes things between them and sees every message.
        {target !== root && ` ${target.name}'s parent is told you wrote to it.`}
      </p>
      <form
        className="team-compose"
        onSubmit={(e) => {
          e.preventDefault()
          send()
        }}
      >
        <select aria-label="To" value={target.id} onChange={(e) => setTo(e.target.value)}>
          {agents.map((a) => (
            <option key={a.id} value={a.id}>
              To: {a.name}
            </option>
          ))}
        </select>
        <input aria-label="Message" placeholder={`Message ${target.name}`} value={text} onChange={(e) => setText(e.target.value)} />
        <button type="submit" disabled={!text.trim() || sending}>
          Send
        </button>
      </form>
    </footer>
  )
}
