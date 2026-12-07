import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react'
import type { AgentKind, AgentStatus } from '../core/agent/interface'
import type { AgentInfo, Command, DiscardInfo, ProjectSettings, SearchHit, TaskInfo } from '../preload/api'
import { conversations, rootOf, sessionTree } from './agent-tree'
import { ChatItem } from './ChatItem'
import { chatMenu, lastReply } from './commands'
import { RequestCard } from './RequestCard'
import { ReviewQueue } from './ReviewQueue'
import { SearchResults, Switcher } from './Search'
import { TerminalView } from './TerminalView'
import { type Item, emptyTranscript, reduce } from './transcript'

const STATUS_LABEL: Record<AgentStatus, string> = {
  idle: 'Idle',
  running: 'Working',
  waitingInput: 'Waiting for you',
  waitingPermission: 'Needs permission',
  done: 'Ended',
  failed: 'Failed',
}

const KIND_LABEL: Record<AgentKind, string> = { 'claude-code': 'Claude Code', codex: 'Codex', fake: 'Fake' }

export function App() {
  const [agents, setAgents] = useState<AgentInfo[]>([])
  const [kinds, setKinds] = useState<AgentKind[]>([])
  const [selected, setSelected] = useState<string>()
  const [error, setError] = useState<string>()
  const [starting, setStarting] = useState<AgentKind>()
  // The chat, or a view opened from the status bar (T38).
  const [view, setView] = useState<'chat' | 'review' | 'inbox'>('chat')
  // The agent tree pane stays as you left it, across chats and launches.
  const [treeOpen, setTreeOpen] = useState(() => localStorage.getItem(TREE_OPEN) === '1')
  const setTree = (open: boolean) => {
    localStorage.setItem(TREE_OPEN, open ? '1' : '0')
    setTreeOpen(open)
  }
  const treeRef = useRef(treeOpen)
  treeRef.current = treeOpen
  useEffect(() => window.husshuss.onAgents(setAgents), [])
  // A clicked notification (T39).
  useEffect(() => window.husshuss.onOpen((target) => ('agent' in target ? (setSelected(target.agent), setView('chat')) : setView('review'))), [])
  useEffect(() => void window.husshuss.kinds().then(setKinds), [])
  const agent = agents.find((a) => a.id === selected)
  const byID = new Map(agents.map((a) => [a.id, a]))
  const session = agent && rootOf(agent, byID)
  const open = (id: string) => (setSelected(id), setView('chat'))
  // Search across chats (T40): results replace the chat list, and opening one scrolls its chat to the message.
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<SearchHit[]>()
  const [jump, setJump] = useState<{ agent: string; index: number; n: number }>()
  const searching = query.trim().length >= 2
  useEffect(() => {
    setHits(undefined)
    if (!searching) return
    let current = true
    const timer = setTimeout(() => void window.husshuss.search(query.trim()).then((found) => current && setHits(found), (e: unknown) => current && (setHits([]), setError(e instanceof Error ? e.message : String(e)))), 200)
    return () => ((current = false), clearTimeout(timer))
  }, [query, searching])
  // The quick switcher (⌘K), and the app menu's other shortcuts (T41). Stop, fork and the terminal are the open chat's.
  const [switching, setSwitching] = useState(false)
  const searchBox = useRef<HTMLInputElement>(null)
  const commands = useRef<(command: Command) => void>(undefined)
  commands.current = (command) => {
    if (command === 'switcher') setSwitching((on) => !on)
    if (command === 'search') searchBox.current?.select()
    if (command === 'newChat' && kinds.includes('claude-code')) newChat('claude-code')
    if (command === 'newCodexChat' && kinds.includes('codex')) newChat('codex')
    if (command === 'tree' && agent && view === 'chat') setTree(!treeRef.current)
  }
  useEffect(() => window.husshuss.onCommand((command) => commands.current?.(command)), [])
  // New chat asks which CLI when there's more than one, in a native menu.
  const pickNewChat = () =>
    kinds.length === 1 ? newChat(kinds[0]!) : void window.husshuss.menu(kinds.map((kind) => ({ id: kind, label: KIND_LABEL[kind] }))).then((kind) => kind && newChat(kind as AgentKind))
  // The status bar's agent count opens the tree: of the open chat's session, or else of the first session with agents at work.
  const showAgents = () => {
    const busy = agents.filter((a) => a.status === 'running' || a.status === 'waitingInput' || a.status === 'waitingPermission')
    if (busy.length && !busy.some((a) => rootOf(a, byID) === session)) setSelected(rootOf(busy[0]!, byID).id)
    setView('chat')
    setTree(true)
  }

  // The project's setup script can take minutes, so the button says it's starting.
  const newChat = (kind: AgentKind) => {
    setError(undefined)
    setStarting(kind)
    window.husshuss
      .newChat(kind)
      .then(
        (info) => info && setSelected(info.id),
        (e: unknown) => setError(e instanceof Error ? e.message : String(e)),
      )
      .finally(() => setStarting(undefined))
  }

  return (
    <div className="app">
      <div className="panes">
        <aside className="sidebar">
          <button type="button" className="new-chat" disabled={!!starting || kinds.length === 0} title="⌘N: Claude Code · ⌥⌘N: Codex" onClick={pickNewChat}>
            {starting ? 'Starting…' : 'New chat'}
          </button>
          <input ref={searchBox} className="search" type="search" placeholder="Search chats" aria-label="Search chats" value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && setQuery('')} />
          {searching ? (
            <SearchResults hits={hits} query={query} agents={agents} kindLabel={KIND_LABEL} open={(hit) => (open(hit.agent), setJump({ agent: hit.agent, index: hit.index, n: Date.now() }))} />
          ) : (
            <nav className="chats">
              {conversations(agents).map(({ agent: a, depth }) => (
                <button
                  key={a.id}
                  type="button"
                  className={a.id === session?.id && view === 'chat' ? 'chat-link selected' : 'chat-link'}
                  style={{ paddingLeft: 8 + depth * 16 }}
                  onClick={() => open(a.id)}
                >
                  <span className={`dot ${a.status}`} role="img" aria-label={STATUS_LABEL[a.status]} />
                  <span className="name">{a.name}</span>
                </button>
              ))}
            </nav>
          )}
          {error && <p className="notice error">{error}</p>}
        </aside>
        {view === 'review' ? (
          <ReviewQueue agents={agents} />
        ) : view === 'inbox' ? (
          <Inbox agents={agents} open={open} />
        ) : agent ? (
          <AgentChat
            key={agent.id}
            agent={agent}
            agents={agents}
            origin={agents.find((a) => a.id === agent.forkedFrom)}
            select={setSelected}
            treeOpen={treeOpen}
            toggleTree={() => setTree(!treeOpen)}
            jump={jump?.agent === agent.id ? jump : undefined}
          />
        ) : (
          <main className="chat">
            <header className="titlebar" />
            <p className="empty muted">{agents.length === 0 ? 'No chats yet. Start one with New chat.' : 'Pick a chat.'}</p>
          </main>
        )}
      </div>
      <StatusBar agents={agents} view={view} toggle={(v) => setView(view === v ? 'chat' : v)} showAgents={showAgents} />
      {switching && <Switcher agents={agents} labels={{ kind: KIND_LABEL, status: STATUS_LABEL }} open={open} close={() => setSwitching(false)} />}
    </div>
  )
}

/** The status bar (T38): agents at work, open requests and merges waiting for review. Each item hides at zero, unless its view is open. */
function StatusBar({ agents, view, toggle, showAgents }: { agents: AgentInfo[]; view: string; toggle: (view: 'review' | 'inbox') => void; showAgents: () => void }) {
  const running = agents.filter((a) => a.status === 'running').length
  const waiting = agents.filter((a) => a.status === 'waitingInput' || a.status === 'waitingPermission').length
  const requests = agents.reduce((n, a) => n + (a.requests?.length ?? 0), 0)
  const reviews = agents.filter((a) => a.pendingMerge).length
  const counts = [running && `${running} running`, waiting && `${waiting} waiting`].filter(Boolean).join(' · ')
  return (
    <footer className="statusbar">
      {counts && (
        <button type="button" className="status-item" title="Show the agent tree" onClick={showAgents}>
          {counts}
        </button>
      )}
      {(requests > 0 || view === 'inbox') && (
        <button type="button" className="status-item" aria-pressed={view === 'inbox'} onClick={() => toggle('inbox')}>
          <span className="dot waitingInput" aria-hidden /> Needs you {requests}
        </button>
      )}
      {(reviews > 0 || view === 'review') && (
        <button type="button" className="status-item" aria-pressed={view === 'review'} onClick={() => toggle('review')}>
          Review {reviews}
        </button>
      )}
    </footer>
  )
}

/** The Needs you inbox (T38): every agent's open questions and permission requests, oldest first, answered in place. */
function Inbox({ agents, open }: { agents: AgentInfo[]; open: (agent: string) => void }) {
  const [error, setError] = useState<string>()
  const byID = new Map(agents.map((a) => [a.id, a]))
  const requests = agents.flatMap((agent) => (agent.requests ?? []).map((r) => ({ agent, ...r }))).sort((a, b) => a.since - b.since)
  return (
    <main className="chat">
      <header className="titlebar">
        Needs you <span className="muted">· {requests.length ? `${requests.length} waiting` : 'nothing waiting'}</span>
      </header>
      <div className="transcript">
        <div className="column inbox">
          {error && <p className="notice error">{error}</p>}
          {requests.length === 0 && <p className="muted">Nothing needs you now.</p>}
          {requests.map(({ agent, request }) => {
            const root = rootOf(agent, byID)
            return (
              <section key={`${agent.id}:${request.id}`}>
                <p className="inbox-from">
                  <button type="button" className="link" onClick={() => open(agent.id)}>
                    {agent.name}
                  </button>
                  <span className="muted">
                    {' '}
                    · {KIND_LABEL[agent.kind]}
                    {root !== agent && ` · in ${root.name}`}
                  </span>
                </p>
                <RequestCard request={request} respond={(answer) => window.husshuss.respond(agent.id, request.id, answer).catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))} />
              </section>
            )
          })}
        </div>
      </div>
    </main>
  )
}

type TextItem = Extract<Item, { kind: 'text' }>

/** Why an agent message can't be forked from, if it can't. */
function forkBlocked(agent: AgentInfo, item: TextItem): string | undefined {
  if (item.open) return 'Still being written'
  if (agent.capabilities.includes('forkAtAnyMessage')) return undefined
  if (!agent.capabilities.includes('forkAtTurnEnd')) return `${KIND_LABEL[agent.kind]} can't fork`
  return item.endsTurn ? undefined : `${KIND_LABEL[agent.kind]} forks only from the last message of a finished turn`
}

/** `origin`: the chat this one was forked from. */
function AgentChat({ agent, agents, origin, select, treeOpen, toggleTree, jump }: { agent: AgentInfo; agents: AgentInfo[]; origin?: AgentInfo; select: (agent: string) => void; treeOpen: boolean; toggleTree: () => void; jump?: { index: number; n: number } }) {
  const [transcript, dispatch] = useReducer(reduce, emptyTranscript)
  useEffect(() => window.husshuss.watch(agent.id, dispatch), [agent.id])
  const { items, status } = transcript
  const turnRunning = status === 'running' || status === 'waitingInput' || status === 'waitingPermission'
  const ended = agent.status === 'done' || agent.status === 'failed'
  const fail = (error: unknown) => dispatch({ error: error instanceof Error ? error.message : String(error) })
  const [raw, setRaw] = useState(false)
  const [editingProject, setEditingProject] = useState(false)
  const [discarding, setDiscarding] = useState(false)
  const forking = useRef(false)
  const startFork = useCallback(
    (message?: string, text?: string, worktree?: 'same' | 'new') => {
      if (forking.current) return
      forking.current = true
      window.husshuss
        .fork(agent.id, message, text, worktree)
        .then(
          (info) => select(info.id),
          (error: unknown) => dispatch({ error: error instanceof Error ? error.message : String(error) }),
        )
        .finally(() => (forking.current = false))
    },
    [agent.id, select],
  )
  // A chat with a branch of its own asks which worktree its fork works in.
  const [forkAsk, setForkAsk] = useState<{ message?: string; text?: string }>()
  const ownsBranch = !!(agent.branch ?? agent.sessionBranch)
  const fork = useCallback((message?: string, text?: string) => (ownsBranch ? setForkAsk({ message, text }) : startFork(message, text)), [ownsBranch, startFork])
  const requests = items.filter((item): item is Extract<Item, { kind: 'request' }> => item.kind === 'request' && item.open)

  // The title bar's More menu, and the app menu's Stop, Fork and Terminal (T41).
  const more = async () => {
    const choice = await window.husshuss.menu(chatMenu(agent))
    if (choice === 'merge') window.husshuss.mergeSession(agent.id).then((notice) => dispatch({ notice }), fail)
    if (choice === 'review') window.husshuss.setReview(agent.id, !agent.review).catch(fail)
    if (choice === 'project') setEditingProject(true)
    if (choice === 'discard') setDiscarding(true)
    if (choice === 'copy' && agent.attachCommand)
      navigator.clipboard.writeText(agent.attachCommand).then(
        () => dispatch({ notice: `Copied: ${agent.attachCommand}` }),
        () => fail(new Error("Couldn't copy the attach command")),
      )
  }
  const commands = useRef<(command: Command) => void>(undefined)
  commands.current = (command) => {
    if (command === 'stop' && turnRunning) window.husshuss.interrupt(agent.id).catch(fail)
    if (command === 'terminal' && agent.attachCommand) setRaw(!raw)
    if (command !== 'fork') return
    const reply = lastReply(items, (item) => forkBlocked(agent, item))
    if ('at' in reply) fork(reply.at.key)
    else dispatch({ notice: reply.why })
  }
  useEffect(() => window.husshuss.onCommand((command) => commands.current?.(command)), [])

  // Follow new output only while the view is scrolled to the bottom.
  const scroller = useRef<HTMLDivElement>(null)
  const atBottom = useRef(true)
  useLayoutEffect(() => {
    if (atBottom.current) scroller.current?.scrollTo({ top: scroller.current.scrollHeight })
  }, [items, raw])
  // A search hit (T40): scroll to its message, counting yours and the agent's, once the chat has loaded.
  const jumped = useRef<number>(undefined)
  useLayoutEffect(() => {
    if (!jump || jumped.current === jump.n) return
    const found = scroller.current?.querySelectorAll('.user-message, .agent-message')[jump.index]
    if (!found) return
    jumped.current = jump.n
    atBottom.current = false
    found.scrollIntoView({ block: 'center' })
    found.classList.add('found')
    setTimeout(() => found.classList.remove('found'), 2000)
  }, [items, raw, jump])

  return (
    <main className="chat">
      <header className="titlebar">
        <span className={`dot ${agent.status}`} aria-hidden />
        {agent.name} <span className="muted">· {KIND_LABEL[agent.kind]} · {STATUS_LABEL[agent.status]}</span>
        <span className="actions">
          <button type="button" aria-pressed={treeOpen} aria-expanded={treeOpen} title="The agents in this session (⇧⌘A)" onClick={toggleTree}>
            Agents
          </button>
          {agent.attachCommand && (
            <button type="button" aria-pressed={raw} title="The agent's terminal (⌃`)" onClick={() => setRaw(!raw)}>
              Terminal
            </button>
          )}
          <button type="button" aria-label="More" title="More" onClick={() => void more()}>
            ⋯
          </button>
        </span>
      </header>
      {treeOpen && <AgentTreePane agent={agent} agents={agents} select={select} />}
      {editingProject && <ProjectSettingsEditor agent={agent.id} close={() => setEditingProject(false)} fail={fail} />}
      {forkAsk && ownsBranch && <ForkCard agent={agent} close={() => setForkAsk(undefined)} fork={(worktree) => (setForkAsk(undefined), startFork(forkAsk.message, forkAsk.text, worktree))} />}
      {discarding && agent.branch && <DiscardCard agent={agent} close={() => setDiscarding(false)} done={(notice) => dispatch({ notice })} fail={fail} />}
      {raw ? (
        <TerminalView agent={agent.id} />
      ) : (
        <div
          ref={scroller}
          className="transcript"
          onScroll={({ currentTarget: el }) => (atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40)}
        >
          <div className="column">
            {origin && (
              <p className="forked-from muted">
                Forked from{' '}
                <button type="button" className="link" onClick={() => select(origin.id)}>
                  {origin.name}
                </button>
              </p>
            )}
            {items.length === 0 && <p className="muted">{agent.kind === 'fake' ? 'Try “reply hi”, “slow”, “tool”, “permission”, “question” or “plan”.' : `Working in ${agent.workingDirectory}`}</p>}
            {(() => {
              // Your message is edited in a fork cut at the agent message before it, or in an empty chat for your first.
              let before: TextItem | undefined
              return items.map((item) => {
                if (item.kind === 'user') return <ChatItem key={item.key} item={item} fork={fork} forkAt={before?.key} forkBlocked={before && forkBlocked(agent, before)} />
                if (item.kind !== 'text') return <ChatItem key={item.key} item={item} />
                before = item
                return <ChatItem key={item.key} item={item} {...(!item.open && { fork, forkAt: item.key, forkBlocked: forkBlocked(agent, item) })} />
              })
            })()}
          </div>
        </div>
      )}
      <WaitingForYou agent={agent} agents={agents} select={select} />
      <TaskList agent={agent} agents={agents} select={select} collapsed={requests.length > 0} />
      <div className="requests column" aria-live="polite">
        {requests.map(({ key, request }) => (
          <RequestCard key={key} request={request} respond={(answer) => window.husshuss.respond(agent.id, request.id, answer).catch(fail)} />
        ))}
      </div>
      {ended ? (
        <Resume agent={agent} fail={fail} />
      ) : (
        <Composer
          turnRunning={turnRunning}
          send={(text) => {
            atBottom.current = true
            return window.husshuss.send(agent.id, text)
          }}
          stop={() => window.husshuss.interrupt(agent.id).catch(fail)}
          fail={fail}
        />
      )}
    </main>
  )
}

const TREE_OPEN = 'agentTreeOpen'

/** The top pane (T37): the session's agent tree, each with its status and branch. Clicking one opens its chat. */
function AgentTreePane({ agent, agents, select }: { agent: AgentInfo; agents: AgentInfo[]; select: (agent: string) => void }) {
  return (
    <nav className="tree-pane" aria-label="Agents in this session">
      {sessionTree(agents, agent).map(({ agent: a, depth }) => (
        <button
          key={a.id}
          type="button"
          className={a.id === agent.id ? 'chat-link selected' : 'chat-link'}
          aria-current={a.id === agent.id || undefined}
          style={{ paddingLeft: 8 + depth * 16 }}
          onClick={() => select(a.id)}
        >
          <span className={`dot ${a.status}`} aria-hidden />
          <span className="name">{a.name}</span>
          <span className="muted">
            {STATUS_LABEL[a.status]}
            {a.branch && ` · ${a.branch}`}
          </span>
        </button>
      ))}
    </nav>
  )
}

const TASK_STATUS: Record<TaskInfo['status'], string> = { todo: 'To do', inProgress: 'In progress', done: 'Done', failed: 'Failed' }

/** The session's other chats waiting for your answer (T36): their questions and permission prompts come to you, not their parent. */
function WaitingForYou({ agent, agents, select }: { agent: AgentInfo; agents: AgentInfo[]; select: (agent: string) => void }) {
  const byID = new Map(agents.map((a) => [a.id, a]))
  const root = rootOf(agent, byID)
  const waiting = agents.filter((a) => a.id !== agent.id && (a.status === 'waitingInput' || a.status === 'waitingPermission') && rootOf(a, byID) === root)
  if (waiting.length === 0) return null
  return (
    <p className="waiting-for-you column">
      Waiting for you:
      {waiting.map((a) => (
        <span key={a.id}>
          <span className={`dot ${a.status}`} aria-hidden />
          <button type="button" className="link" onClick={() => select(a.id)}>
            {a.name}
          </button>{' '}
          <span className="muted">{a.status === 'waitingPermission' ? 'asks to use a tool' : 'asks a question'}</span>
        </span>
      ))}
    </p>
  )
}

/** The session's task list (T34), in every chat of the session: the main agent keeps it, through its task tools.
 *  It folds to its summary line while a card waits for your answer, so the card sits by the composer (T37). */
function TaskList({ agent, agents, select, collapsed }: { agent: AgentInfo; agents: AgentInfo[]; select: (agent: string) => void; collapsed: boolean }) {
  const byID = new Map(agents.map((a) => [a.id, a]))
  const root = rootOf(agent, byID)
  const tasks = root.tasks ?? []
  if (tasks.length === 0) return null
  const done = tasks.filter((t) => t.status === 'done').length
  const titles = new Map(tasks.map((t) => [t.id, t]))
  return (
    <details className="tasks column" open={!collapsed}>
      <summary>
        Tasks · {done} of {tasks.length} done
      </summary>
      <ul>
        {tasks.map((task) => {
          const assignee = task.assignee ? byID.get(task.assignee) : undefined
          const waiting = task.blockedBy.filter((id) => titles.get(id)?.status !== 'done').map((id) => titles.get(id)?.title ?? id)
          return (
            <li key={task.id} className={`task ${task.status}`} title={task.notes}>
              <span className="task-status">{TASK_STATUS[task.status]}</span>
              <span className="task-title">{task.title}</span>
              {assignee && (
                <button type="button" className="link" onClick={() => select(assignee.id)}>
                  {assignee.name}
                </button>
              )}
              {assignee?.branch && <span className="muted">{assignee.branch}</span>}
              {waiting.length > 0 && <span className="muted">waits for {waiting.join(', ')}</span>}
            </li>
          )
        })}
      </ul>
    </details>
  )
}

/** An ended chat keeps its history; Resume starts the agent again from its stored session, unless its branch is gone. */
function Resume({ agent, fail }: { agent: AgentInfo; fail: (error: unknown) => void }) {
  const [starting, setStarting] = useState(false)
  if (agent.removed)
    return (
      <div className="composer column">
        <p className="muted">This agent has ended. Its branch was merged or discarded, so it can't be resumed.</p>
      </div>
    )
  const resume = () => {
    setStarting(true)
    window.husshuss
      .resume(agent.id)
      .catch(fail)
      .finally(() => setStarting(false))
  }
  return (
    <div className="composer column">
      <p className="muted">This chat has ended.</p>
      <button type="button" disabled={starting} onClick={resume}>
        {starting ? 'Resuming…' : 'Resume'}
      </button>
    </div>
  )
}

/** The project's settings: whether every merge waits for your review, and the setup script each new worktree runs. */
function ProjectSettingsEditor({ agent, close, fail }: { agent: string; close: () => void; fail: (error: unknown) => void }) {
  const [setup, setSetup] = useState<ProjectSettings>()
  const [script, setScript] = useState('')
  const [review, setReview] = useState(false)
  const [saving, setSaving] = useState(false)
  useEffect(
    () =>
      void window.husshuss.projectSettings(agent).then((loaded) => {
        setSetup(loaded)
        setScript(loaded.script)
        setReview(loaded.review)
      }, fail),
    [agent],
  )
  if (!setup) return null
  const save = () => {
    setSaving(true)
    window.husshuss
      .setProjectSettings(agent, script, review)
      .then(close, fail)
      .finally(() => setSaving(false))
  }
  return (
    <div className="column setup">
      <section className="card" aria-label="Project settings">
        <p>
          <strong>Project settings</strong> <span className="muted mono">{setup.project}</span>
        </p>
        <label className="option">
          <input type="checkbox" checked={review} onChange={(e) => setReview(e.target.checked)} /> Every merge waits for your review
        </label>
        <p className="muted">
          An agent's merge waits in Review until you approve it or ask for changes. To review one chat or agent only, use Review merges in its chat.
        </p>
        <p>
          <strong>Setup script</strong>
        </p>
        <p className="muted">
          Runs in each new worktree of this project before its agent starts, in your login shell. Use it to install dependencies and copy files git doesn't track.{' '}
          <span className="mono">$HUSSHUSS_PROJECT</span> is this folder, for example <span className="mono">cp "$HUSSHUSS_PROJECT/.env" .</span>
        </p>
        <p className="muted">
          Saving doesn't run it. Chats and writers that already exist, this one included, keep the setup they started with: only new ones get your changes. To keep a
          file like <span className="mono">.env</span> in step everywhere, link it instead: <span className="mono">ln -s "$HUSSHUSS_PROJECT/.env" .</span>
        </p>
        <textarea aria-label="Setup script" className="mono" spellCheck={false} placeholder="npm install" value={script} onChange={(e) => setScript(e.target.value)} />
        <div className="actions">
          <button type="button" onClick={close}>
            Cancel
          </button>
          <button type="button" disabled={saving} onClick={save}>
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </section>
    </div>
  )
}

/** Asks which worktree a fork of a chat with its own branch works in: that branch's, or a new one from the files at the message. */
function ForkCard({ agent, close, fork }: { agent: AgentInfo; close: () => void; fork: (worktree: 'same' | 'new') => void }) {
  const branch = agent.branch ?? agent.sessionBranch
  return (
    <div className="column setup">
      <section className="card" aria-label="Fork">
        <p>
          <strong>Which worktree should the fork of {agent.name} use?</strong> <span className="muted mono">{branch}</span>
        </p>
        <p>
          <strong>Same worktree:</strong> the fork works on {branch} in {agent.name}'s folder, with the files as they are now. Both chats change the same files
          {agent.branch ? ', and merging or discarding the branch ends both.' : '.'}
        </p>
        <p>
          <strong>New worktree:</strong> the fork gets a branch and folder of its own, with the files as they were at that message, uncommitted changes included.
        </p>
        <div className="actions">
          <button type="button" onClick={close}>
            Cancel
          </button>
          <button type="button" onClick={() => fork('same')}>
            Same worktree
          </button>
          <button type="button" onClick={() => fork('new')}>
            New worktree
          </button>
        </div>
      </section>
    </div>
  )
}

/** Asks before discarding the agent's branch, saying what would be lost (T29). */
function DiscardCard({ agent, close, done, fail }: { agent: AgentInfo; close: () => void; done: (notice: string) => void; fail: (error: unknown) => void }) {
  const [info, setInfo] = useState<DiscardInfo>()
  const [busy, setBusy] = useState(false)
  useEffect(() => void window.husshuss.discardInfo(agent.id).then(setInfo, fail), [agent.id])
  if (!info) return null
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
  const lost = [
    info.commits ? `${plural(info.commits, 'commit')} that no other branch has` : '',
    info.files.length ? `${plural(info.files.length, 'uncommitted file')} (${info.files.join(', ')})` : '',
  ].filter(Boolean)
  const discard = () => {
    setBusy(true)
    window.husshuss
      .discard(agent.id)
      .then((text) => (done(text), close()), fail)
      .finally(() => setBusy(false))
  }
  return (
    <div className="column setup">
      <section className="card" aria-label="Discard branch">
        <p>
          <strong>Discard {agent.name}'s branch?</strong> <span className="muted mono">{info.branch}</span>
        </p>
        <p>
          {agent.name} stops, and its branch and folder are deleted.{' '}
          {lost.length ? `You lose ${lost.join(' and ')}. This can't be undone.` : 'Nothing is lost: its commits are on another branch, and its folder has no changes.'}
        </p>
        <div className="actions">
          <button type="button" onClick={close}>
            Cancel
          </button>
          <button type="button" disabled={busy} onClick={discard}>
            {busy ? 'Discarding…' : 'Discard'}
          </button>
        </div>
      </section>
    </div>
  )
}

interface ComposerProps {
  turnRunning: boolean
  send: (text: string) => Promise<void>
  stop: () => void
  fail: (error: unknown) => void
}

/** Enter sends (also mid-turn: the agent queues it), Shift+Enter adds a line. */
function Composer({ turnRunning, send, stop, fail }: ComposerProps) {
  const [text, setText] = useState('')
  const submit = () => {
    if (text.trim() === '') return
    setText('')
    send(text).catch((error: unknown) => {
      setText((current) => current || text)
      fail(error)
    })
  }
  return (
    <form
      className="composer column"
      onSubmit={(event) => {
        event.preventDefault()
        submit()
      }}
    >
      <textarea
        aria-label="Message"
        placeholder="Message the agent"
        rows={1}
        autoFocus
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault()
            submit()
          }
        }}
      />
      {turnRunning ? (
        <button type="button" onClick={stop}>
          Stop
        </button>
      ) : (
        <button type="submit" disabled={text.trim() === ''}>
          Send
        </button>
      )}
    </form>
  )
}
