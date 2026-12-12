import { type ReactNode, useState } from 'react'
import type { AgentKind, AgentStatus } from '../core/agent/interface'
import type { AgentInfo, SearchHit } from '../preload/api'
import { rootOf, switcherMatches } from './agent-tree'
import { chatTitle } from './columns'

// Search across chats and the quick switcher (T40).

const AUTHOR: Record<SearchHit['author'], string> = { me: 'You: ', agent: '', parent: 'Parent: ', system: 'HussHuss: ' }

/** `text` with each match of `query` marked. */
function Marked({ text, query }: { text: string; query: string }) {
  const lower = text.toLowerCase()
  const q = query.trim().toLowerCase()
  const parts: ReactNode[] = []
  let from = 0
  for (let at = lower.indexOf(q); q && at >= 0; at = lower.indexOf(q, from)) {
    parts.push(text.slice(from, at), <mark key={at}>{text.slice(at, at + q.length)}</mark>)
    from = at + q.length
  }
  parts.push(text.slice(from))
  return <>{parts}</>
}

export function SearchResults({ hits, query, agents, kindLabel, open }: { hits?: SearchHit[]; query: string; agents: AgentInfo[]; kindLabel: Record<AgentKind, string>; open: (hit: SearchHit) => void }) {
  const byID = new Map(agents.map((a) => [a.id, a]))
  if (!hits) return <p className="muted">Searching…</p>
  const shown = hits.filter((hit) => byID.has(hit.agent))
  if (!shown.length) return <p className="muted">No messages match.</p>
  return (
    <nav className="chats" aria-label="Search results">
      {shown.map((hit) => {
        const agent = byID.get(hit.agent)!
        const root = rootOf(agent, byID)
        return (
          <button key={`${hit.agent}:${hit.index}`} type="button" className="search-hit" onClick={() => open(hit)}>
            <span className="search-hit-from">
              {root === agent ? chatTitle(agent) : agent.name}
              <span className="muted">
                {' '}
                · {kindLabel[agent.kind]}
                {root !== agent && ` · in ${chatTitle(root)}`}
              </span>
            </span>
            <span className="search-hit-text">
              <span className="muted">{AUTHOR[hit.author]}</span>
              <Marked text={hit.snippet} query={query} />
            </span>
          </button>
        )
      })}
    </nav>
  )
}

export function Switcher({ agents, labels, open, close }: { agents: AgentInfo[]; labels: { kind: Record<AgentKind, string>; status: Record<AgentStatus, string> }; open: (agent: string) => void; close: () => void }) {
  const [query, setQuery] = useState('')
  const [at, setAt] = useState(0)
  const byID = new Map(agents.map((a) => [a.id, a]))
  const matches = switcherMatches(agents, query)
  const current = matches[Math.min(at, matches.length - 1)]
  const pick = (agent: AgentInfo) => (open(agent.id), close())
  return (
    <div className="switcher-backdrop" onMouseDown={close}>
      <div className="switcher" role="dialog" aria-label="Go to a chat" onMouseDown={(e) => e.stopPropagation()}>
        <input
          autoFocus
          role="combobox"
          aria-expanded
          aria-controls="switcher-list"
          aria-activedescendant={current && `switch-${current.id}`}
          placeholder="Go to a chat or agent"
          value={query}
          onChange={(e) => (setQuery(e.target.value), setAt(0))}
          onKeyDown={(e) => {
            if (e.key === 'Escape') close()
            else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault()
              setAt(Math.max(0, Math.min(matches.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1))))
            } else if (e.key === 'Enter' && current) pick(current)
          }}
        />
        <ul id="switcher-list" role="listbox" aria-label="Chats and agents">
          {matches.map((agent) => {
            const root = rootOf(agent, byID)
            return (
              <li key={agent.id} id={`switch-${agent.id}`} role="option" aria-selected={agent === current} onMouseMove={() => setAt(matches.indexOf(agent))} onClick={() => pick(agent)}>
                <span className={`dot ${agent.status}`} aria-hidden />
                <span className="name">{root === agent ? chatTitle(agent) : agent.name}</span>
                <span className="muted">
                  {' '}
                  · {labels.kind[agent.kind]} · {labels.status[agent.status]}
                  {root !== agent && ` · in ${chatTitle(root)}`}
                </span>
              </li>
            )
          })}
          {matches.length === 0 && <li className="muted">No chat or agent matches.</li>}
        </ul>
      </div>
    </div>
  )
}
