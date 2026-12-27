import { type ReactNode, useEffect, useRef, useState } from 'react'
import type { AgentInfo, Commit, FileChange } from '../preload/api'
import { gitGraph, type GraphRow } from './git-graph'

// The sidebar's views of the open chat's session (T70): the files where it works, and its commits.

/** What `load` gives: asked again when `key` changes, when you come back to the window, and every 3 s while `busy`. */
function useLive<T>(load: () => Promise<T>, key: string, busy: boolean): { data?: T; error?: string } {
  const [state, setState] = useState<{ data?: T; error?: string }>({})
  const latest = useRef(load)
  latest.current = load
  useEffect(() => {
    let turn = 0
    let timer: ReturnType<typeof setTimeout>
    const run = async () => {
      const mine = ++turn
      clearTimeout(timer)
      const next = await latest.current().then((data) => ({ data }), (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }))
      if (mine !== turn) return
      setState(next)
      if (busy) timer = setTimeout(run, 3000)
    }
    void run()
    window.addEventListener('focus', run)
    return () => {
      turn = -1
      clearTimeout(timer)
      window.removeEventListener('focus', run)
    }
  }, [key, busy])
  return state
}

const STATUS_WORD: Record<string, string> = { A: 'Added', M: 'Modified', D: 'Deleted', R: 'Renamed' }

function Mark({ status }: { status: string }) {
  const word = STATUS_WORD[status] ?? 'Changed'
  return (
    <span className={`mark ${word.toLowerCase()}`} title={word} aria-label={word}>
      {status}
    </span>
  )
}

const Chevron = ({ open }: { open: boolean }) => (
  <svg className={open ? 'chevron open' : 'chevron'} width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" aria-hidden="true">
    <path d="m9 5 7 7-7 7" />
  </svg>
)

/** The folders you opened in each chat's tree, so they're still open when you come back to it. */
const opened = new Map<string, string[]>()

/** The tree of the folder the open chat works in, with a mark on what changed since its branch started, then its commands' temporary files. */
export function FilesView({ agent }: { agent: AgentInfo }) {
  const [open, setOpen] = useState(() => opened.get(agent.id) ?? [])
  const { data, error } = useLive(() => window.husshuss.files(agent.id, ['', ...open]), open.join('\n'), agent.status === 'running')
  if (error) return <p className="muted side-note">{error}</p>
  if (!data) return null
  const toggle = (path: string) => {
    const now = open.includes(path) ? open.filter((p) => p !== path) : [...open, path]
    opened.set(agent.id, now)
    setOpen(now)
  }
  // A new folder comes as one path ending in "/", which covers all that's in it.
  const statusOf = (path: string) => data.changes.find((c) => c.path === path || (c.path.endsWith('/') && `${path}/`.startsWith(c.path)))?.status
  const changedIn = (path: string) => data.changes.some((c) => c.path.startsWith(`${path}/`))
  const list = (folder: string, depth: number): ReactNode => (
    <ul>
      {data.folders[folder]?.map((entry) => {
        const path = folder ? `${folder}/${entry.name}` : entry.name
        const status = statusOf(path)
        const indent = { paddingLeft: 6 + depth * 12 }
        const isOpen = open.includes(path)
        return (
          <li key={path}>
            {entry.folder ? (
              <button type="button" className="tree-row" style={indent} aria-expanded={isOpen} title={path} onClick={() => toggle(path)}>
                <Chevron open={isOpen} />
                <span className="name">{entry.name}</span>
                {status ? <Mark status={status} /> : changedIn(path) && <span className="mark dot" title="Has changes" aria-label="Has changes" />}
              </button>
            ) : (
              <div className="tree-row file" style={indent} title={path}>
                <span className="name">{entry.name}</span>
                {status && <Mark status={status} />}
              </div>
            )}
            {entry.folder && isOpen && list(path, depth + 1)}
          </li>
        )
      })}
    </ul>
  )
  return (
    <nav className="side-tree files-tree" aria-label="Files">
      <p className="muted side-note mono" title={agent.workingDirectory}>
        {agent.workingDirectory.split('/').at(-1)}
      </p>
      {list('', 0)}
      {data.temp && (
        <>
          <p className="muted side-note" title={`${data.temp}\nKept until your Mac restarts`}>
            Temporary files
          </p>
          {list(data.temp, 0)}
        </>
      )}
    </nav>
  )
}

const LANE = 12
const DOT = 15 // the dot's distance from the row's top: the middle of its first line
const x = (lane: number) => 7 + lane * LANE

function Lines({ row, lanes, kind }: { row: GraphRow; lanes: number; kind: string }) {
  return (
    <svg className="graph" width={x(lanes - 1) + 7} aria-hidden="true">
      {row.past.map((lane) => (
        <line key={`p${lane}`} x1={x(lane)} x2={x(lane)} y1="0" y2="100%" />
      ))}
      {row.into.map((lane) => (
        <path key={`i${lane}`} d={`M${x(lane)} 0C${x(lane)} ${DOT * 0.7} ${x(row.lane)} ${DOT * 0.3} ${x(row.lane)} ${DOT}`} />
      ))}
      {row.out.map((lane) => (
        <g key={`o${lane}`}>
          <path d={`M${x(row.lane)} ${DOT}C${x(row.lane)} ${DOT * 1.7} ${x(lane)} ${DOT * 1.3} ${x(lane)} ${DOT * 2}`} />
          <line x1={x(lane)} x2={x(lane)} y1={DOT * 2} y2="100%" />
        </g>
      ))}
      <circle className={kind} cx={x(row.lane)} cy={DOT} r="4" />
    </svg>
  )
}

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
/** The time for a commit from today, the date for an older one. */
const when = (at: number) => {
  const date = new Date(at)
  return date.toDateString() === new Date().toDateString() ? date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : date.toLocaleDateString([], { month: 'short', day: 'numeric' })
}

/** The session's commits as a graph, from what isn't committed yet down to the commit it started from. */
export function GitView({ session, agents }: { session: AgentInfo; agents: AgentInfo[] }) {
  const [open, setOpen] = useState<string>()
  const busy = agents.some((a) => a.status === 'running')
  const { data, error } = useLive(() => window.husshuss.history(session.id), '', busy)
  if (error) return <p className="muted side-note">{error}</p>
  if (!data) return null
  const { base, commits, working } = data
  const nodes = [...(working ? [{ hash: '', parents: [working.head] }] : []), ...commits, base]
  const { rows, lanes } = gitGraph(nodes)
  // A branch goes by its agent's name; the session's own is above the list.
  const label = (branch: string) => agents.find((a) => a.branch === branch)?.name ?? branch
  const row = (at: number, kind: string, title: string, detail: string, files: FileChange[], hover: string, labels: string[] = []) => {
    const { hash } = nodes[at]!
    const text = (
      <>
        <span className="line">
          <span className="name">{title}</span>
          {files.length > 0 && <Chevron open={open === hash} />}
        </span>
        <span className="muted sub">{detail}</span>
        {labels.map((name) => (
          <span key={name} className="chip" title={name}>
            {name}
          </span>
        ))}
      </>
    )
    return (
      <li key={hash} style={{ paddingLeft: x(lanes - 1) + 7 }}>
        <Lines row={rows[at]!} lanes={lanes} kind={kind} />
        {files.length > 0 ? (
          <button type="button" className="commit" aria-expanded={open === hash} title={hover} onClick={() => setOpen(open === hash ? undefined : hash)}>
            {text}
          </button>
        ) : (
          <div className="commit" title={hover}>
            {text}
          </div>
        )}
        {open === hash && (
          <ul className="commit-files">
            {files.map((file) => (
              <li key={file.path} title={file.path}>
                <Mark status={file.status} />
                <span>{file.path}</span>
              </li>
            ))}
          </ul>
        )}
      </li>
    )
  }
  const about = (c: Commit) => `${c.subject}\n${c.hash}\n${c.author}, ${new Date(c.at).toLocaleString()}`
  const first = working ? 1 : 0
  return (
    <section className="side-tree git-tree" aria-label="Commits in this session">
      <p className="muted side-note">
        <span className="mono" title={data.branch}>
          {data.branch}
        </span>
        <br />
        {data.more ? `the last ${commits.length} commits` : count(commits.length, 'commit')} since {data.baseBranch} at <span className="mono">{base.hash.slice(0, 7)}</span>
      </p>
      <ol>
        {working && row(0, 'folder', working.uncommitted.length ? 'Not committed yet' : 'Everything is committed', working.uncommitted.length ? count(working.uncommitted.length, 'file') : 'nothing left over in the folder', working.uncommitted, 'The session’s folder, compared with its last commit')}
        {commits.map((c, i) =>
          row(first + i, c.parents.length > 1 ? 'merge' : '', c.subject, `${c.hash.slice(0, 7)} · ${c.parents.length > 1 ? 'merge' : count(c.files.length, 'file')} · ${when(c.at)}`, c.files, about(c), c.branches.filter((b) => b !== data.branch).map(label)),
        )}
        {row(nodes.length - 1, 'base', base.subject, `${base.hash.slice(0, 7)} · ${when(base.at)}`, [], about(base), [`Base · ${data.baseBranch}`])}
      </ol>
    </section>
  )
}
