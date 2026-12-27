import { type ReactNode, useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react'
import type { AgentKind, AgentStatus } from '../core/agent/interface'
import type { AgentCli, AgentInfo, CliModels, Command, DiscardInfo, DoctorReport, ProjectSettings, SearchHit } from '../preload/api'
import { conversations, rootOf, sessionTree } from './agent-tree'
import { Board } from './Board'
import { badge, byProject, chatTitle, crew, projectName, statusWord, taskWord } from './columns'
import { AgentsContext, ChatItem } from './ChatItem'
import { Flow } from './Flow'
import { chatMenu, lastReply } from './commands'
import { Performance } from './PerformancePanel'
import { ModelPicker } from './ModelPicker'
import { ProviderCard } from './ProviderCard'
import { NewChat } from './NewChat'
import { RequestCard, allowTool } from './RequestCard'
import { ReviewQueue } from './ReviewQueue'
import { SearchResults, Switcher } from './Search'
import { SessionPanel } from './SessionPanel'
import { FilesView, GitView } from './SessionTrees'
import type { TeamTab } from './TeamDrawer'
import { useTeam } from './team'
import { Setup } from './Setup'
import { SETUP_COMPLETED, shouldShowSetup } from './setup-logic'
import { TerminalView } from './TerminalView'
import { type Item, emptyTranscript, groupSteps, reduce, taskSpent } from './transcript'
import { UpdateItem } from './UpdateItem'

const STATUS_LABEL: Record<AgentStatus, string> = {
  idle: 'Idle',
  running: 'Working',
  waitingInput: 'Waiting for you',
  waitingPermission: 'Needs permission',
  done: 'Ended',
  failed: 'Failed',
}

/** CLI names for chats whose CLI isn't installed now; installed CLIs name themselves (T63). */
const KIND_LABEL: Record<AgentKind, string> = { 'claude-code': 'Claude Code', codex: 'Codex', agy: 'Antigravity', fake: 'Fake' }

export function App() {
  const [agents, setAgents] = useState<AgentInfo[]>([])
  const [clis, setClis] = useState<{ kind: AgentKind; label: string }[]>([])
  const kinds = clis.map((c) => c.kind)
  const kindLabel: Record<AgentKind, string> = { ...KIND_LABEL, ...Object.fromEntries(clis.map((c) => [c.kind, c.label])) }
  const [selected, setSelected] = useState<string>()
  const [error, setError] = useState<string>()
  const [starting, setStarting] = useState<AgentKind>()
  // The board is home (T58); a chat, or the review of a merge, opens from it.
  const [view, setView] = useState<'board' | 'chat' | 'review' | 'flow' | 'new'>('board')
  const [reviewing, setReviewing] = useState<string>()
  // A session's team (T58): its drawer on the board (C2), or its flow (C3).
  const [team, setTeam] = useState<{ root: string; tab: TeamTab }>()
  const [flowOf, setFlowOf] = useState<string>()
  const flowRoot = view === 'flow' ? agents.find((a) => a.id === flowOf) : undefined
  const flowLog = useTeam(flowRoot?.id, agents)
  const showTeam = (root: string, tab: TeamTab = 'messages') => (setTeam({ root, tab }), setView('board'))
  const showFlow = (root: string) => (setFlowOf(root), setView('flow'))
  // The agent tree pane stays as you left it, across chats and launches.
  const [treeOpen, setTreeOpen] = useState(() => localStorage.getItem(TREE_OPEN) === '1')
  const setTree = (open: boolean) => {
    localStorage.setItem(TREE_OPEN, open ? '1' : '0')
    setTreeOpen(open)
  }
  // What the sidebar lists under its buttons, kept the same way: the chats, or the open chat's files or commits (T70).
  const [side, setSide] = useState<Side>(() => SIDES.find((s) => s === localStorage.getItem(SIDE)) ?? 'chats')
  const showSide = (next: Side) => {
    localStorage.setItem(SIDE, next)
    setSide(next)
  }
  const treeRef = useRef(treeOpen)
  treeRef.current = treeOpen
  useEffect(() => window.husshuss.onAgents(setAgents), [])
  // A clicked notification (T39).
  useEffect(() => window.husshuss.onOpen((target) => ('agent' in target ? (setSelected(target.agent), setView('chat')) : (setReviewing(undefined), setView('review')))), [])
  const refreshKinds = () =>
    void window.husshuss.kinds().then(setClis, (error: unknown) => setError(error instanceof Error ? error.message : String(error)))
  useEffect(refreshKinds, [])
  // The models of the CLIs signed in now (T69): asked again whenever you come back to the window, say from signing in to one.
  const [models, setModels] = useState<CliModels[]>()
  useEffect(() => {
    const load = () => void window.husshuss.models().then(setModels, () => setModels((known) => known ?? []))
    load()
    window.addEventListener('focus', load)
    return () => window.removeEventListener('focus', load)
  }, [])
  // The setup screen (I2): on first launch, and whenever no CLI is usable. Reopened from the app menu's Setup….
  // `update`: opened from the status bar to update that CLI.
  const [setup, setSetup] = useState<{ report?: DoctorReport; update?: AgentCli }>()
  useEffect(() => {
    const completed = localStorage.getItem(SETUP_COMPLETED) === '1'
    window.husshuss.doctor().then(
      (report) => shouldShowSetup(completed, report) && setSetup({ report }),
      () => shouldShowSetup(completed, undefined) && setSetup({}),
    )
  }, [])
  const finishSetup = (completed: boolean) => {
    if (completed) localStorage.setItem(SETUP_COMPLETED, '1')
    void window.husshuss.closeSetup().catch(() => undefined)
    setSetup(undefined)
    refreshKinds() // a CLI installed or signed in here is offered by New chat now
  }
  const agent = agents.find((a) => a.id === selected)
  const byID = new Map(agents.map((a) => [a.id, a]))
  const session = agent && rootOf(agent, byID)
  const [focused, setFocused] = useState(() => document.hasFocus())
  useEffect(() => {
    const updateFocus = () => setFocused(document.hasFocus())
    window.addEventListener('focus', updateFocus)
    window.addEventListener('blur', updateFocus)
    updateFocus()
    return () => {
      window.removeEventListener('focus', updateFocus)
      window.removeEventListener('blur', updateFocus)
    }
  }, [])
  const viewedChat = view === 'chat' && focused && !setup ? agent : undefined
  useLayoutEffect(() => {
    if (viewedChat?.completedAt !== undefined) {
      localStorage.setItem(`seen-completion:${viewedChat.id}`, String(viewedChat.completedAt))
    }
  }, [viewedChat])
  const open = (id: string) => (setSelected(id), setView('chat'))
  const review = (merge?: string) => (setReviewing(merge), setView('review'))
  const fail = (e: unknown) => setError(e instanceof Error ? e.message : String(e))
  // Search across chats (T40): results replace the chat list, and opening one scrolls its chat to the message.
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<SearchHit[]>()
  const [jump, setJump] = useState<{ agent: string; index: number; n: number }>()
  const searching = query.trim().length >= 2
  useEffect(() => {
    setHits(undefined)
    if (!searching) return
    let current = true
    const timer = setTimeout(() => void window.husshuss.search(query.trim()).then((found) => current && setHits(found), (e: unknown) => current && (setHits([]), fail(e))), 200)
    return () => ((current = false), clearTimeout(timer))
  }, [query, searching])
  // The quick switcher (⌘K), and the app menu's other shortcuts (T41). Stop, fork and the terminal are the open chat's.
  const [switching, setSwitching] = useState(false)
  const searchBox = useRef<HTMLInputElement>(null)
  const commands = useRef<(command: Command) => void>(undefined)
  commands.current = (command) => {
    if (command === 'setup') setSetup((open) => open ?? {})
    if (command === 'switcher') setSwitching((on) => !on)
    if (command === 'search') {
      // Search lives in the chat sidebar: from the board, it opens there.
      setView((v) => (v === 'board' ? 'chat' : v))
      setTimeout(() => searchBox.current?.select())
    }
    if (command === 'newChat') pickNewChat(undefined, kinds.includes('claude-code') ? 'claude-code' : undefined)
    if (command === 'newCodexChat' && kinds.includes('codex')) pickNewChat(undefined, 'codex')
    if (command === 'newAgyChat' && kinds.includes('agy')) pickNewChat(undefined, 'agy')
    if (command === 'tree' && agent && view === 'chat') setTree(!treeRef.current)
  }
  useEffect(() => window.husshuss.onCommand((command) => commands.current?.(command)), [])
  // New chat opens its page (T71), with the project and CLI chosen if given: a project's + button, or ⌘N / ⌥⌘N.
  const [newFor, setNewFor] = useState<{ project?: string; kind?: AgentKind; n: number }>({ n: 0 })
  const pickNewChat = (project?: string, kind?: AgentKind) => {
    setError(undefined)
    setNewFor(({ n }) => ({ project, kind, n: n + 1 }))
    setView('new')
  }

  // The project's setup script can take minutes, so the page says it's starting. Your first message goes once it has.
  const newChat = (kind: AgentKind, project: string, text: string) => {
    setError(undefined)
    setStarting(kind)
    window.husshuss
      .newChat(kind, project)
      .then(async (info) => {
        if (!info) return
        open(info.id)
        if (text) await window.husshuss.send(info.id, text)
      })
      .catch(fail)
      .finally(() => setStarting(undefined))
  }
  const newChatButton = (
    <button type="button" className="new-chat" disabled={!!starting} title="⌘N: Claude Code · ⌥⌘N: Codex · ⌥⇧⌘N: Antigravity" onClick={() => pickNewChat()}>
      {starting ? 'Starting…' : 'New chat'}
    </button>
  )
  const requests = agents.reduce((n, a) => n + (a.requests?.length ?? 0) + Number(!!a.providerIssue), 0)
  const reviews = agents.filter((a) => a.pendingMerge).length

  if (setup)
    return (
      <div className="app">
        <Setup initial={setup.report} update={setup.update} onReport={refreshKinds} done={finishSetup} />
      </div>
    )

  return (
    <div className="app">
      {view === 'board' || (view === 'flow' && !flowRoot) ? (
        <Board agents={agents} kindLabel={kindLabel} open={open} review={review} newChat={newChatButton} newChatIn={starting ? undefined : pickNewChat} error={error} fail={fail} team={team} setTeam={setTeam} flow={showFlow} />
      ) : flowRoot ? (
        <Flow
          root={flowRoot}
          agents={agents}
          log={flowLog}
          kindLabel={kindLabel}
          back={() => setView('board')}
          messages={() => showTeam(flowRoot.id)}
          tasks={() => showTeam(flowRoot.id, 'tasks')}
          open={open}
        />
      ) : (
        <div className="panes">
          <aside className="sidebar">
            {/* Laid out as option A's mockup, with All agents for the board (T58). */}
            <button type="button" className="new-chat side-new" aria-pressed={view === 'new'} disabled={!!starting} title="⌘N: Claude Code · ⌥⌘N: Codex · ⌥⇧⌘N: Antigravity" onClick={() => pickNewChat()}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <path d="M12 5v14M5 12h14" />
              </svg>
              {starting ? 'Starting…' : 'New chat'}
            </button>
            <label className="search-box">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <circle cx="11" cy="11" r="7" />
                <path d="m20 20-3.5-3.5" />
              </svg>
              <input ref={searchBox} className="search" type="search" placeholder="Search chats" aria-label="Search chats" value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && setQuery('')} />
              <kbd>⌘F</kbd>
            </label>
            <nav className="side-nav" aria-label="Views">
              <button type="button" className="side-row" title="Every agent, by what it needs from you" onClick={() => setView('board')}>
                <span className="side-label">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                    <rect x="3" y="3" width="7" height="18" rx="1.5" />
                    <rect x="14" y="3" width="7" height="11" rx="1.5" />
                  </svg>
                  All agents
                </span>
              </button>
              <button type="button" className="side-row" title="Questions and permission requests waiting for you, on the board" onClick={() => setView('board')}>
                <span className="side-label">
                  <span className="dot waitingInput" />
                  Needs you
                </span>
                {requests > 0 && <span className="count needs">{requests}</span>}
              </button>
              <button type="button" className="side-row" aria-pressed={view === 'review'} title="Merges waiting for your review" onClick={() => review()}>
                <span className="side-label">
                  <span className="dot" />
                  Review
                </span>
                {reviews > 0 && <span className="count">{reviews}</span>}
              </button>
            </nav>
            {agent && !searching && (
              <div className="side-tabs" role="group" aria-label="Sidebar shows">
                {SIDES.map((s) => (
                  <button key={s} type="button" aria-pressed={side === s} onClick={() => showSide(s)}>
                    {SIDE_LABEL[s]}
                  </button>
                ))}
              </div>
            )}
            {searching ? (
              <SearchResults hits={hits} query={query} agents={agents} kindLabel={kindLabel} open={(hit) => (open(hit.agent), setJump({ agent: hit.agent, index: hit.index, n: Date.now() }))} />
            ) : agent && side === 'files' ? (
              <FilesView key={agent.id} agent={agent} />
            ) : agent && session && side === 'git' ? (
              <GitView key={session.id} session={session} agents={sessionTree(agents, agent).map((row) => row.agent)} />
            ) : (
              <nav className="chats">
                {byProject(conversations(agents).reverse()).map(({ project, rows }) => (
                  <section key={project} className="project">
                    <h2>
                      {project}
                      {rows[0]!.agent.project && (
                        <button type="button" className="project-new" disabled={!!starting} title={`New chat in ${project}`} aria-label={`New chat in ${project}`} onClick={() => pickNewChat(rows[0]!.agent.project)}>
                          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
                            <path d="M12 5v14M5 12h14" />
                          </svg>
                        </button>
                      )}
                    </h2>
                    {rows.map(({ agent: a, depth }) => {
                      const team = crew(a, agents).total
                      const word = statusWord(a, true)
                      const completed = a.completedAt !== undefined && a.id !== viewedChat?.id &&
                        localStorage.getItem(`seen-completion:${a.id}`) !== String(a.completedAt)
                      const tone = a.providerIssue || a.requests?.length ? 'waitingInput' : a.status === 'idle' && completed ? 'completed' : a.status
                      const status = tone === 'completed' ? 'Completed' : word
                      return (
                        <button
                          key={a.id}
                          type="button"
                          className={a.id === session?.id && view === 'chat' ? 'chat-link chat-row selected' : 'chat-link chat-row'}
                          style={{ paddingLeft: 8 + depth * 16 }}
                          onClick={() => open(a.id)}
                        >
                          <span className="line">
                            <span className="name">{chatTitle(a)}</span>
                            {tone !== 'idle' && <span className={`dot ${tone}`} title={status} />}
                          </span>
                          <span className="muted sub">
                            {kindLabel[a.kind]}
                            {team > 0 && ` · ${team} agent${team === 1 ? '' : 's'}`} · {status.toLowerCase()}
                          </span>
                        </button>
                      )
                    })}
                  </section>
                ))}
              </nav>
            )}
            {error && view !== 'new' && <p className="notice error">{error}</p>}
            <UpdateItem updateCli={(cli) => setSetup({ update: cli })} />
          </aside>
          {view === 'new' ? (
            <NewChat key={newFor.n} agents={agents} clis={clis} initialKind={newFor.kind} initialProject={newFor.project} starting={!!starting} error={error} start={newChat} fail={fail} />
          ) : view === 'review' ? (
            <ReviewQueue key={reviewing} agents={agents} initial={reviewing} />
          ) : agent ? (
            <AgentsContext.Provider value={byID}>
              <AgentChat
                kindLabel={kindLabel}
                models={models}
                key={agent.id}
                agent={agent}
                agents={agents}
                origin={agents.find((a) => a.id === agent.forkedFrom)}
                select={setSelected}
                review={review}
                team={showTeam}
                flow={showFlow}
                treeOpen={treeOpen}
                toggleTree={() => setTree(!treeOpen)}
                jump={jump?.agent === agent.id ? jump : undefined}
              />
            </AgentsContext.Provider>
          ) : (
            <main className="chat">
              <header className="titlebar" />
              <p className="empty muted">{agents.length === 0 ? 'No chats yet. Start one with New chat.' : 'Pick a chat.'}</p>
            </main>
          )}
        </div>
      )}
      {switching && <Switcher agents={agents} labels={{ kind: kindLabel, status: STATUS_LABEL }} open={open} close={() => setSwitching(false)} />}
    </div>
  )
}

type TextItem = Extract<Item, { kind: 'text' }>

/** Why an agent message can't be forked from, if it can't. */
function forkBlocked(agent: AgentInfo, item: TextItem, cli: string): string | undefined {
  if (item.open) return 'Still being written'
  if (agent.capabilities.includes('forkAtAnyMessage')) return undefined
  if (!agent.capabilities.includes('forkAtTurnEnd')) return `${cli} can't fork`
  return item.endsTurn ? undefined : `${cli} forks only from the last message of a finished turn`
}

/** `origin`: the chat this one was forked from. */
function AgentChat({ agent, agents, origin, select, review, team, flow, treeOpen, toggleTree, jump, kindLabel, models }: { kindLabel: Record<AgentKind, string>; models?: CliModels[]; agent: AgentInfo; agents: AgentInfo[]; origin?: AgentInfo; select: (agent: string) => void; review: (merge: string) => void; team: (root: string) => void; flow: (root: string) => void; treeOpen: boolean; toggleTree: () => void; jump?: { index: number; n: number } }) {
  const [transcript, dispatch] = useReducer(reduce, emptyTranscript)
  useEffect(() => window.husshuss.watch(agent.id, dispatch), [agent.id])
  const [showCalls, setShowCalls] = useState(() => localStorage.getItem(MODEL_CALLS) === '1')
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
  // Stable, so finished items don't re-render when the agent list changes; reads the latest list.
  const latest = useRef(agents)
  latest.current = agents
  const names = useCallback((id: string) => latest.current.find((a) => a.id === id)?.name, [])
  const parent = agents.find((a) => a.id === agent.parent)?.name
  const root = rootOf(agent, new Map(agents.map((a) => [a.id, a])))
  const chip = badge(agent, !agent.parent)

  // The title bar's More menu, and the app menu's Stop, Fork and Terminal (T41).
  const more = async () => {
    const choice = await window.husshuss.menu(chatMenu(agent, root.allowed, showCalls))
    if (choice === 'calls') {
      localStorage.setItem(MODEL_CALLS, showCalls ? '0' : '1')
      setShowCalls(!showCalls)
    }
    if (choice === 'ask' || choice === 'askShell') {
      const allowed = rootOf(agent, new Map(latest.current.map(a => [a.id, a]))).allowed ?? []
      const tools = choice === 'askShell' ? allowed.filter(t => t !== 'run_command')
        : [...allowed.filter(t => t === 'run_command'), ...(allowed.includes('*') ? [] : ['*'])]
      window.husshuss.allowTools(agent.id, tools).catch(fail)
    }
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
    const reply = lastReply(items, (item) => forkBlocked(agent, item, kindLabel[agent.kind]))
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
    const found = scroller.current?.querySelectorAll('.user-message, .parent-message, .event, .agent-message')[jump.index]
    if (!found) return
    jumped.current = jump.n
    atBottom.current = false
    found.scrollIntoView({ block: 'center' })
    found.classList.add('found')
    setTimeout(() => found.classList.remove('found'), 2000)
  }, [items, raw, jump])

  return (
    <>
    <main className="chat">
      <header className="titlebar">
        <div className="heading">
          <span className="title">{agent.parent ? agent.name : chatTitle(agent)}</span>
          <span className="muted">
            {[agent.parent && `in ${chatTitle(root)}`, agent.project && projectName(agent), kindLabel[agent.kind], agent.model, root.allowed?.includes('*') && 'other tools allowed', root.allowed?.includes('run_command') && 'offline shell allowed for session'].filter(Boolean).join(' · ')}
            {(agent.branch ?? agent.sessionBranch) && (
              <>
                {' · '}
                <span className="mono">{agent.branch ?? agent.sessionBranch}</span>
              </>
            )}
          </span>
        </div>
        <span className={`chip ${chip.tone}`}>{chip.word}</span>
        <span className="actions">
          <button type="button" aria-pressed={treeOpen} aria-expanded={treeOpen} title="This session's agents, tasks and merges (⇧⌘A)" onClick={toggleTree}>
            Agents {sessionTree(agents, agent).length}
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
      {transcript.timing && !raw && <Performance timing={transcript.timing} />}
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
            {items.length === 0 && <p className="muted">Working in {agent.workingDirectory}</p>}
            {(() => {
              // Your message is edited in a fork cut at the agent message before it, or in an empty chat for your first.
              let before: TextItem | undefined
              const show = (item: Item) => {
                if (item.kind === 'user') return <ChatItem key={item.key} item={item} fork={fork} forkAt={before?.key} forkBlocked={before && forkBlocked(agent, before, kindLabel[agent.kind])} parent={parent} />
                if (item.kind !== 'text') return <ChatItem key={item.key} item={item} names={names} showCalls={showCalls} />
                before = item
                return <ChatItem key={item.key} item={item} {...(!item.open && { fork, forkAt: item.key, forkBlocked: forkBlocked(agent, item, kindLabel[agent.kind]) })} />
              }
              // A run of steps reads as one card (option A).
              return groupSteps(items).map((group) =>
                Array.isArray(group) ? (
                  <div key={group[0]!.key} className="steps">
                    {group.map(show)}
                  </div>
                ) : (
                  show(group)
                ),
              )
            })()}
            {agent.queued?.map((text, i) => (
              <div key={`queued:${i}`} className="user-message queued">
                <div className="user">{text}</div>
                <p className="muted">{ended ? `Not delivered: ${agent.name} stopped before reading it.` : `Queued: ${agent.name} reads it when its current turn ends.`}</p>
              </div>
            ))}
          </div>
        </div>
      )}
      {!treeOpen && <WaitingForYou agent={agent} agents={agents} select={select} />}
      {agent.handoff && (
        <div className="handoff column muted">
          {agent.handoff.task ? (
            <>Handoff · {agent.handoff.strategy && <span title={`Estimated history: ${agent.handoff.estimate?.toLocaleString()} tokens`}>{agent.handoff.strategy === 'D' ? 'D · Full history' : 'I2 · Task notes and checkpoint'} · </span>}{kindLabel[agent.handoff.previous]} → {kindLabel[agent.handoff.current]} · {agent.handoff.trigger} · {new Date(agent.handoff.at).toLocaleString()}</>
          ) : (
            `Switched from ${kindLabel[agent.handoff.previous]} to ${kindLabel[agent.handoff.current]} · ${new Date(agent.handoff.at).toLocaleString()}`
          )}
        </div>
      )}
      {!treeOpen && <TaskChips agent={agent} agents={agents} select={select} fail={fail} />}
      <div className="requests column" aria-live="polite">
        {agent.providerIssue && <ProviderCard key={agent.providerIssue.id} agent={agent} kindLabel={kindLabel} fail={fail} />}
        {requests.map(({ key, request }) => (
          <RequestCard key={key} request={request} respond={(answer) => window.husshuss.respond(agent.id, request.id, answer).catch(fail)} allow={(tool) => allowTool(agents, agent, tool).catch(fail)} />
        ))}
      </div>
      {ended && agent.removed ? (
        <div className="composer column">
          <p className="muted">This agent has ended. Its branch was merged or discarded, so it takes no more messages.</p>
        </div>
      ) : (
        <Composer
          turnRunning={turnRunning}
          ended={ended}
          send={(text) => {
            atBottom.current = true
            return window.husshuss.send(agent.id, text)
          }}
          stop={() => window.husshuss.interrupt(agent.id).catch(fail)}
          fail={fail}
          switching={!!agent.next}
        >
          <ModelPicker agent={agent} clis={models} kindLabel={kindLabel} turnRunning={turnRunning} fail={fail} />
        </Composer>
      )}
    </main>
    {treeOpen && (
      <SessionPanel
        agent={agent}
        agents={agents}
        kindLabel={kindLabel}
        select={select}
        review={review}
        messages={() => team(root.id)}
        flow={() => flow(root.id)}
        merge={() => window.husshuss.mergeSession(root.id).then((notice) => dispatch({ notice }), fail)}
        fail={fail}
      />
    )}
    </>
  )
}

const TREE_OPEN = 'agentTreeOpen'
const SIDE = 'sidebarView'
const SIDES = ['chats', 'files', 'git'] as const
type Side = (typeof SIDES)[number]
const SIDE_LABEL: Record<Side, string> = { chats: 'Chats', files: 'Files', git: 'Git' }
/** The "Show Model Calls" flag (T61), off by default. */
const MODEL_CALLS = 'showModelCalls'

/** The session's other chats waiting for your answer (T36): their questions and permission prompts come to you, not their parent. */
function WaitingForYou({ agent, agents, select }: { agent: AgentInfo; agents: AgentInfo[]; select: (agent: string) => void }) {
  const byID = new Map(agents.map((a) => [a.id, a]))
  const root = rootOf(agent, byID)
  const waiting = agents.filter((a) => a.id !== agent.id && (a.providerIssue || a.status === 'waitingInput' || a.status === 'waitingPermission') && rootOf(a, byID) === root)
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
          <span className="muted">{a.providerIssue ? 'has a provider warning' : a.status === 'waitingPermission' ? 'asks to use a tool' : 'asks a question'}</span>
        </span>
      ))}
    </p>
  )
}

/** The session's task list (T34), in one line of chips above the composer (option A); the session panel has it in full.
 *  Each chip opens its assignee's chat. */
function TaskChips({ agent, agents, select, fail }: { fail: (error: unknown) => void; agent: AgentInfo; agents: AgentInfo[]; select: (agent: string) => void }) {
  const byID = new Map(agents.map((a) => [a.id, a]))
  const tasks = rootOf(agent, byID).tasks ?? []
  if (tasks.length === 0) return null
  const done = tasks.filter((t) => t.status === 'done').length
  return (
    <div className="task-chips column" aria-label="Tasks">
      <strong>
        Tasks {done} of {tasks.length}
      </strong>
      {tasks.map((task) => {
        const assignee = task.assignee ? byID.get(task.assignee) : undefined
        const word = taskWord(task, tasks)
        return (
          <span key={task.id}>
          <button type="button" className={`chip task-${task.status}`} title={[task.title, taskSpent(task)?.line].filter(Boolean).join('\n')} disabled={!assignee} onClick={() => assignee && select(assignee.id)}>
            {assignee?.name ?? task.title} · {word.toLowerCase()}
            {assignee?.handoff?.task === task.id && ' ↪ ' + assignee.handoff.current}
          </button>
          {assignee && task.status === 'inProgress' && <button className="chip" title="Stop this CLI and continue in a fresh session" onClick={async () => {
            try {
              const choices = await window.husshuss.kinds()
              const kind = await window.husshuss.menu(choices.map(c => ({ id: c.kind, label: 'Hand off to ' + c.label })))
              if (kind) { await window.husshuss.handoff(assignee.id, task.id, kind as AgentKind); select(assignee.id) }
            } catch (error) { fail(error) }
          }}>Hand off</button>}
          </span>
        )
      })}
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
  /** An ended chat: your message resumes it first. */
  ended: boolean
  /** Your message starts another CLI first (T69). */
  switching: boolean
  /** Shown under the message box. */
  children: ReactNode
  send: (text: string) => Promise<void>
  stop: () => void
  fail: (error: unknown) => void
}

/** Enter sends (also mid-turn: the agent queues it), Shift+Enter adds a line. */
function Composer({ turnRunning, ended, switching, children, send, stop, fail }: ComposerProps) {
  const [text, setText] = useState('')
  const [starting, setStarting] = useState<string>()
  const submit = () => {
    if (text.trim() === '' || starting) return
    setText('')
    setStarting(turnRunning ? undefined : switching ? 'Switching…' : ended ? 'Resuming…' : undefined)
    send(text)
      .catch((error: unknown) => {
        setText((current) => current || text)
        fail(error)
      })
      .finally(() => setStarting(undefined))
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
        placeholder={ended ? 'This chat has ended. Send a message to resume it.' : 'Message the agent'}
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
        <button type="submit" disabled={text.trim() === '' || !!starting}>
          {starting ?? 'Send'}
        </button>
      )}
      {children}
    </form>
  )
}
