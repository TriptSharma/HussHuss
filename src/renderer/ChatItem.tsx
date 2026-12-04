import { type ComponentProps, memo, useRef, useState } from 'react'
import Markdown, { type Components, type ExtraProps } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { FileDiff } from '../core/agent/interface'
import { diffLineKind, diffLines, diffStats } from './diff'
import type { Item } from './transcript'

/** Items never change once replaced, so memo keeps finished messages from re-parsing on every delta. */
export const ChatItem = memo(function ChatItem({ item }: { item: Item }) {
  switch (item.kind) {
    case 'user':
      return (
        <div className="user">
          {item.message.author !== 'user' && <span className="muted">{item.message.author}: </span>}
          {item.message.text}
        </div>
      )
    case 'text':
      return (
        <div className="text">
          <Markdown remarkPlugins={[remarkGfm]} components={components}>
            {item.text}
          </Markdown>
        </div>
      )
    case 'tool':
      return <ToolCallView item={item} />
    case 'request':
      return <RequestLine item={item} />
    case 'notice':
      return <p className={item.error ? 'notice error' : 'notice'}>{item.text}</p>
  }
})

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
const components: Components = {
  pre: CodeBlock,
  a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noreferrer" />,
}

function ToolCallView({ item }: { item: Extract<Item, { kind: 'tool' }> }) {
  const { call, result } = item
  const state = item.open ? 'running' : result?.isError ? 'failed' : 'idle'
  return (
    <div className="tool">
      <details>
        <summary>
          <span className={`dot ${state}`} role="img" aria-label={item.open ? 'running' : result?.isError ? 'failed' : 'finished'} />
          <strong>{call.name}</strong> <span className="muted">{call.summary}</span>
        </summary>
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

// shortcut: a plain line until T13 builds the answer cards.
function RequestLine({ item }: { item: Extract<Item, { kind: 'request' }> }) {
  const { kind } = item.request
  const text =
    kind.type === 'permission'
      ? `Permission requested: ${kind.tool} ${kind.summary}`
      : kind.type === 'question'
        ? `Question: ${kind.questions.map((q) => q.text).join(' · ')}`
        : 'Plan waiting for approval'
  return (
    <p className={item.open ? 'request open' : 'request'}>
      {text}
      <span className="muted">{item.open ? ' — answering comes later; Stop withdraws it' : ' — closed'}</span>
    </p>
  )
}

function prettyJSON(json: string): string {
  try {
    return JSON.stringify(JSON.parse(json), null, 2)
  } catch {
    return json
  }
}
