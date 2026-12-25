import { useState } from 'react'
import type { AgentKind } from '../core/agent/interface'
import type { AgentInfo } from '../preload/api'

/** A project the page offers: a folder a chat already has, or one you just picked. */
interface Project {
  path: string
  name: string
  chats: number
}

const LAST_KIND = 'newChatKind'
const folderName = (path: string) => path.split('/').filter(Boolean).at(-1) ?? path

/** Your projects, newest chat first, with how many main chats each has. */
export function recentProjects(agents: AgentInfo[]): Project[] {
  const found = new Map<string, Project>()
  for (const agent of [...agents].reverse()) {
    if (!agent.project) continue
    const project = found.get(agent.project) ?? { path: agent.project, name: folderName(agent.project), chats: 0 }
    if (!agent.parent) project.chats++
    found.set(agent.project, project)
  }
  return [...found.values()]
}

interface NewChatProps {
  agents: AgentInfo[]
  clis: { kind: AgentKind; label: string }[]
  /** Chosen when the page opens: from ⌘N / ⌥⌘N, or a project's + button. */
  initialKind?: AgentKind
  initialProject?: string
  starting: boolean
  error?: string
  /** Starts the chat and sends `text` first, if any. */
  start: (kind: AgentKind, project: string, text: string) => void
  fail: (error: unknown) => void
}

/** The New chat page (T71): a composer first, with the project and CLI under it, instead of the folder picker. */
export function NewChat({ agents, clis, initialKind, initialProject, starting, error, start, fail }: NewChatProps) {
  const [picked, setPicked] = useState<Project[]>([])
  const known = recentProjects(agents)
  const projects = [...picked.filter((p) => !known.some((k) => k.path === p.path)), ...known]
  const [project, setProject] = useState<string | undefined>(initialProject ?? known[0]?.path)
  const remembered = clis.find((c) => c.kind === localStorage.getItem(LAST_KIND))?.kind
  const [kind, setKind] = useState<AgentKind | undefined>(initialKind ?? remembered ?? clis[0]?.kind)
  const chosenKind = clis.some((c) => c.kind === kind) ? kind : clis[0]?.kind
  const [text, setText] = useState('')
  const current = projects.find((p) => p.path === project)

  const openFolder = () =>
    void window.husshuss.pickFolder().then((folder) => {
      if (!folder) return
      if (!known.some((k) => k.path === folder)) setPicked((list) => [{ path: folder, name: folderName(folder), chats: 0 }, ...list.filter((p) => p.path !== folder)])
      setProject(folder)
    }, fail)
  const chooseProject = async () => {
    const choice = await window.husshuss.menu([
      ...projects.map((p) => ({ id: p.path, label: p.name, checked: p.path === project })),
      ...(projects.length ? [null] : []),
      { id: '', label: 'Open folder…' },
    ])
    if (choice === undefined) return
    if (choice === '') openFolder()
    else setProject(choice)
  }
  const chooseKind = (next: AgentKind) => {
    localStorage.setItem(LAST_KIND, next)
    setKind(next)
  }
  const ready = !!current && !!chosenKind && !starting
  const submit = () => {
    if (!ready) return
    start(chosenKind, current.path, text.trim())
  }

  return (
    <main className="chat new-page">
      <header className="titlebar" />
      <div className="new-scroll">
        <div className="new-home">
          <div className="new-hero">
            <span className="new-mark" aria-hidden="true">
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12Z" />
                <path d="M9 11h6M9 14.5h3.5" />
              </svg>
            </span>
            <h1>What should we work on?</h1>
            <p className="muted">{current ? `A new chat in ${current.name}, on a branch of its own.` : 'Pick a project, then describe the task.'}</p>
          </div>

          <form
            className="new-box"
            onSubmit={(event) => {
              event.preventDefault()
              submit()
            }}
          >
            <textarea
              aria-label="First message"
              placeholder={current ? `Describe the task for ${current.name}…` : 'Open a project folder to begin…'}
              rows={3}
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
            <div className="new-bar">
              <button type="button" className="new-chip" title="The folder the chat works in" onClick={() => void chooseProject()}>
                <FolderIcon />
                <span className="new-chip-label">{current?.name ?? 'Choose project'}</span>
                <Chevron />
              </button>
              {clis.length > 1 ? (
                <span className="new-seg" role="radiogroup" aria-label="Agent">
                  {clis.map((c) => (
                    <button key={c.kind} type="button" role="radio" aria-checked={c.kind === chosenKind} onClick={() => chooseKind(c.kind)}>
                      {c.label}
                    </button>
                  ))}
                </span>
              ) : (
                clis[0] && <span className="new-chip static">{clis[0].label}</span>
              )}
              <span className="new-hint muted">
                <kbd>⏎</kbd> start · <kbd>⇧⏎</kbd> new line
              </span>
              <button type="submit" className="new-send" disabled={!ready} aria-label="Start chat" title={current ? 'Start chat' : 'Choose a project first'}>
                {starting ? (
                  <span className="new-spinner" aria-hidden="true" />
                ) : (
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M12 19V5M5 12l7-7 7 7" />
                  </svg>
                )}
              </button>
            </div>
          </form>
          {starting && <p className="new-status muted">Starting… the project's setup script can take a minute.</p>}
          {error && <p className="notice error">{error}</p>}
          {clis.length === 0 && <p className="notice error">No agent CLI is ready. Open Setup… from the app menu to install or sign in to one.</p>}

          <section className="new-projects" aria-label="Projects">
            <h2>{projects.length ? 'Recent projects' : 'Projects'}</h2>
            <div className="new-grid">
              {projects.map((p) => (
                <button key={p.path} type="button" className="new-card" aria-pressed={p.path === project} title={p.path} onClick={() => setProject(p.path)}>
                  <span className="new-card-top">
                    <FolderIcon />
                    <span className="new-card-name">{p.name}</span>
                  </span>
                  <span className="new-card-path mono">{p.path.replace(/^\/Users\/[^/]+/, '~')}</span>
                  <span className="new-card-meta muted">{p.chats === 0 ? 'New project' : `${p.chats} chat${p.chats === 1 ? '' : 's'}`}</span>
                </button>
              ))}
              <button type="button" className="new-card open" onClick={openFolder}>
                <span className="new-card-plus" aria-hidden="true">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                    <path d="M12 5v14M5 12h14" />
                  </svg>
                </span>
                <span className="new-card-name">Open folder…</span>
                <span className="new-card-meta muted">Any folder on this Mac</span>
              </button>
            </div>
          </section>
        </div>
      </div>
    </main>
  )
}

const FolderIcon = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" aria-hidden="true">
    <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
  </svg>
)

const Chevron = () => (
  <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="new-chev">
    <path d="m6 9 6 6 6-6" />
  </svg>
)
