import { type ComponentProps, createContext, memo, useContext, useEffect, useRef, useState } from 'react'
import Markdown, { type Components, type ExtraProps } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { FileDiff, OutgoingMessage } from '../core/agent/interface'
import { isAppTool } from '../core/control-protocol'
import type { AgentInfo } from '../preload/api'
import { badge } from './columns'
import { diffLineKind, diffLines, diffStats } from './diff'
import { toolPhrase } from './tool-phrase'
import { type Item, type ModelCall, answerSummary, duration, requestTitle, spentLine, tokens } from './transcript'

/** Starts a chat forked at agent message `message` (or empty, without one) and sends it `text`, if given. */
export type Fork = (message?: string, text?: string) => void

/**
 * Items never change once replaced, so memo keeps finished messages from re-parsing on every delta.
 * `fork` (stable) offers "Fork from here" on an agent message, and "Edit and fork" on one of yours: forked
 * at `forkAt`, the agent message before it, or empty when there's none. `forkBlocked` says why it's off.
 */
export const ChatItem = memo(function ChatItem({ item, fork, forkAt, forkBlocked, names, parent, showCalls }: { item: Item; fork?: Fork; forkAt?: string; forkBlocked?: string; names?: Names; parent?: string; showCalls?: boolean }) {
  switch (item.kind) {
    case 'user':
      if (item.message.author === 'system') return <EventLine text={item.message.text} />
      return <UserMessage message={item.message} fork={fork} forkAt={forkAt} forkBlocked={forkBlocked} parent={parent} />
    case 'text':
      return (
        <div className="agent-message">
          <div className="text">
            <Markdown remarkPlugins={[remarkGfm]} components={components}>
              {item.text}
            </Markdown>
          </div>
          {fork && (
            <button type="button" className="fork" disabled={!!forkBlocked} title={forkBlocked ?? 'A new chat with the conversation up to here'} onClick={() => fork(forkAt)}>
              Fork from here
            </button>
          )}
        </div>
      )
    case 'tool':
      return <ToolCallView item={item} names={names} />
    case 'request':
      return <RequestLine item={item} />
    case 'notice':
      return <p className={item.error ? 'notice error' : 'notice'}>{item.text}</p>
    case 'stats': {
      const { line, detail } = spentLine(item.spent, item.wall)
      // Behind the "Show Model Calls" flag: the line opens a table of the turn's model calls.
      if (showCalls && item.calls?.length)
        return (
          <details className="turn-stats">
            <summary title={detail}>{line}</summary>
            <ModelCalls calls={item.calls} />
          </details>
        )
      return (
        <p className="turn-stats" title={detail}>
          {line}
        </p>
      )
    }
  }
})

/** Every agent by id, so a step that started one shows how it is doing now (T58). */
export const AgentsContext = createContext<Map<string, AgentInfo>>(new Map())

/** The live state of the agent a spawn_agent call started, from the agent_id in its result; Queued while held. */
function Started({ output }: { output?: string }) {
  const agents = useContext(AgentsContext)
  const id = output?.match(/agent_id ([\w-]+)/)?.[1]
  const agent = id ? agents.get(id) : undefined
  const chip = agent ? badge(agent) : output?.startsWith('Held') ? { word: 'Queued', tone: 'idle' } : undefined
  return chip ? <span className={`chip ${chip.tone}`}>{chip.word}</span> : null
}

/** Gives an agent's name by id, for tool calls that act on one. */
export type Names = (id: string) => string | undefined

/** A note from HussHuss (T58), like a sub-agent's result or a merge: one line, opened for the rest. */
function EventLine({ text }: { text: string }) {
  const [first = '', ...rest] = text.trim().split('\n')
  const body = rest.join('\n').trim()
  const line = first.replace(/ \(agent_id [^)]*\)/g, '').replace(/:$/, '')
  if (!body) return <p className="event">{line}</p>
  return (
    <details className="event">
      <summary>{line}</summary>
      <div className="text">
        <Markdown remarkPlugins={[remarkGfm]} components={components}>
          {body}
        </Markdown>
      </div>
    </details>
  )
}

/** `parent`: the name of the agent that started this one, which writes its messages with `author: 'parent'`. */
function UserMessage({ message, fork, forkAt, forkBlocked, parent }: { message: OutgoingMessage; fork?: Fork; forkAt?: string; forkBlocked?: string; parent?: string }) {
  const [draft, setDraft] = useState<string>()
  if (fork && draft !== undefined)
    return (
      <form
        className="edit-message"
        onSubmit={(e) => {
          e.preventDefault()
          fork(forkAt, draft)
          setDraft(undefined)
        }}
      >
        <textarea aria-label="Edited message" value={draft} onChange={(e) => setDraft(e.target.value)} autoFocus />
        <p className="muted">Starts a new chat with the conversation before this message, then sends this. This chat stays as it is.</p>
        <div className="actions">
          <button type="button" onClick={() => setDraft(undefined)}>
            Cancel
          </button>
          <button type="submit" disabled={!draft.trim()}>
            Fork with this message
          </button>
        </div>
      </form>
    )
  if (message.author === 'parent')
    return (
      <div className="parent-message">
        <p className="from muted">From {parent ?? 'its parent'}</p>
        <div className="user">{message.text}</div>
      </div>
    )
  return (
    <div className="user-message">
      <div className="user">{message.text}</div>
      {fork && (
        <button type="button" className="fork" disabled={!!forkBlocked} title={forkBlocked ?? 'Edit this message in a new chat'} onClick={() => setDraft(message.text)}>
          Edit and fork
        </button>
      )}
    </div>
  )
}

function CodeBlock({ node: _node, ...props }: ComponentProps<'pre'> & ExtraProps) {
  const pre = useRef<HTMLPreElement>(null)
  const [label, setLabel] = useState('Copy')
  const copy = () =>
    navigator.clipboard.writeText(pre.current?.textContent ?? '').then(
      () => setLabel('Copied'),
      () => setLabel('Copy failed'),
    )
  return (
    <div className="code-block">
      <button type="button" className="copy" onClick={() => void copy()} onBlur={() => setLabel('Copy')}>
        {label}
      </button>
      <pre ref={pre} {...props} />
    </div>
  )
}

// The window opens new-window links in the browser (src/main).
export const components: Components = {
  pre: CodeBlock,
  a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noreferrer" />,
}

// Local to this row. No progress events enter the transcript or wake an agent.
function CommandElapsed({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 15_000)
    return () => clearInterval(timer)
  }, [])
  return <span className="muted phrase" title="Elapsed since the command was requested, including approval time">{duration(Math.max(0, now - startedAt))}</span>
}

function ToolCallView({ item, names }: { item: Extract<Item, { kind: 'tool' }>; names?: Names }) {
  const { call, result } = item
  const phrase = toolPhrase(call, names)
  const state = item.open ? 'running' : result?.isError ? 'failed' : 'idle'
  if (isAppTool(call.name, 'submit_work')) return <ReportView item={item} state={state} />
  if (isAppTool(call.name, 'merge_agent')) return <MergeView item={item} state={state} />
  return (
    <div className="tool">
      <details>
        <summary>
          <span className={`dot ${state}`} role="img" aria-label={item.open ? 'running' : result?.isError ? 'failed' : 'finished'} />
          {item.open && item.startedAt !== undefined && (call.name === 'Bash' || call.name === 'commandExecution' || isAppTool(call.name, 'run_command')) ? (
            <><span className="phrase">Running</span><CommandElapsed startedAt={item.startedAt} /></>
          ) : <span className="phrase">{phrase.text}</span>}
          {phrase.detail && <span className="muted">{phrase.detail}</span>}
          {isAppTool(call.name, 'spawn_agent') && <Started output={result?.output} />}
        </summary>
        <p className="label">Tool</p>
        <p className="mono tool-name">{call.name}</p>
        <p className="label">Input</p>
        <pre>{prettyJSON(call.inputJSON)}</pre>
        {result?.output && (
          <>
            <p className="label">Output</p>
            <pre className={result.isError ? 'error' : undefined}>{result.output}</pre>
          </>
        )}
      </details>
      {result?.diff && <DiffView diff={result.diff} />}
    </div>
  )
}

/** A merge_agent call, open: what was merged where, or why it wasn't. */
function MergeView({ item, state }: { item: Extract<Item, { kind: 'tool' }>; state: string }) {
  const { result } = item
  return (
    <div className="tool report">
      <details open>
        <summary>
          <span className={`dot ${state}`} role="img" aria-label={item.open ? 'running' : result?.isError ? 'failed' : 'finished'} />
          <strong>Merge</strong> {item.open && <span className="muted">merging…</span>}
        </summary>
        {result?.output && <pre className={result.isError ? 'error' : undefined}>{result.output}</pre>}
      </details>
    </div>
  )
}

/** A completion report, open: the reader came for it. Rejected calls show why. */
function ReportView({ item, state }: { item: Extract<Item, { kind: 'tool' }>; state: string }) {
  let report: { goal?: unknown; approach?: unknown; assumptions?: unknown } = {}
  try {
    report = JSON.parse(item.call.inputJSON) as typeof report
  } catch {
    // shown as missing fields
  }
  const assumptions = Array.isArray(report.assumptions) ? report.assumptions.map(String) : []
  return (
    <div className="tool report">
      <details open>
        <summary>
          <span className={`dot ${state}`} role="img" aria-label={item.open ? 'running' : item.result?.isError ? 'failed' : 'finished'} />
          <strong>Completion report</strong>
        </summary>
        <p className="label">Goal</p>
        <p>{String(report.goal ?? '')}</p>
        <p className="label">Approach</p>
        <div className="text">
          <Markdown remarkPlugins={[remarkGfm]} components={components}>
            {String(report.approach ?? '')}
          </Markdown>
        </div>
        <p className="label">Assumptions</p>
        {assumptions.length ? (
          <ul>
            {assumptions.map((text, i) => (
              <li key={i}>{text}</li>
            ))}
          </ul>
        ) : (
          <p>None</p>
        )}
        {item.result?.isError && <pre className="error">{item.result.output}</pre>}
      </details>
    </div>
  )
}

function DiffView({ diff }: { diff: FileDiff }) {
  const { added, removed } = diffStats(diff.unified)
  return (
    <div className="diff">
      <div className="diff-header">
        {diff.path} <span className="added">+{added}</span> <span className="removed">−{removed}</span>
      </div>
      <pre>
        {diffLines(diff.unified).map((line, i) => (
          <span key={i} className={`line ${diffLineKind(line)}`}>
            {line || ' '}
          </span>
        ))}
      </pre>
    </div>
  )
}

/** The request's record in the transcript; while open, its card sits above the composer. */
function RequestLine({ item }: { item: Extract<Item, { kind: 'request' }> }) {
  return (
    <div className={item.open ? 'request open' : 'request'}>
      {requestTitle(item.request.kind)}
      <span className="muted"> — {item.open ? 'waiting for your answer' : answerSummary(item.request.kind, item.answer)}</span>
      {item.output && <pre style={{ maxHeight: '14em', overflow: 'auto' }}>{item.output}</pre>}
    </div>
  )
}

export function prettyJSON(json: string): string {
  try {
    return JSON.stringify(JSON.parse(json), null, 2)
  } catch {
    return json
  }
}

/** A turn's model calls: each re-sends the whole conversation, so its input is what came before plus what's new since the call before. */
function ModelCalls({ calls }: { calls: ModelCall[] }) {
  const models = [...new Set(calls.flatMap((c) => (c.model ? [c.model] : [])))]
  return (
    <>
      {models.length === 1 && <p className="muted model-calls-note">Model: {models[0]}</p>}
      <table className="model-calls">
        <thead>
          <tr>
            <th>Call</th>
            <th>Input</th>
            <th>Cached</th>
            <th>Grew</th>
            <th>Output</th>
            <th>Time</th>
            <th>What it did</th>
          </tr>
        </thead>
        <tbody>
          {calls.map((call, i) => (
            <tr key={i}>
              <td>
                {i + 1}
                {models.length > 1 && call.model && <span className="muted"> {call.model}</span>}
              </td>
              <td title={call.usage.input.toLocaleString()}>{tokens(call.usage.input)}</td>
              <td title={call.usage.cachedInput.toLocaleString()}>{tokens(call.usage.cachedInput)}</td>
              <td>{i === 0 ? 'start' : `+${tokens(call.usage.input - calls[i - 1]!.usage.input)}`}</td>
              <td>{tokens(call.usage.output)}</td>
              <td>{duration(call.ms)}</td>
              <td className="did">{call.did.join(' · ') || '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted model-calls-note">
        Each call re-sends the whole conversation. The first call&apos;s input is mostly the CLI&apos;s own instructions and tool definitions, plus the agent&apos;s role and the message it got. Grew is what the conversation added since the call before: tool results, and what the model wrote. Cached input costs about a tenth of new input.
      </p>
    </>
  )
}
