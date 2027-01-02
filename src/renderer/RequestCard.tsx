import { useState } from 'react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { Answer, Question, RequestKind, UserRequest } from '../core/agent/interface'
import type { AgentInfo } from '../preload/api'
import { rootOf } from './agent-tree'
import { components, prettyJSON } from './ChatItem'

/** Lets the agent's whole session, sub-agents included, run `tool` without asking you; "*" excludes managed commands. */
export function allowTool(agents: AgentInfo[], agent: AgentInfo, tool: string): Promise<void> {
  const { allowed = [] } = rootOf(agent, new Map(agents.map((a) => [a.id, a])))
  return window.husshuss.allowTools(agent.id, tool === '*' ? [...allowed.filter(t => t === 'run_command'), '*'] : [...allowed, tool])
}

interface CardProps<K extends RequestKind['type']> {
  kind: Extract<RequestKind, { type: K }>
  busy: boolean
  answer: (answer: Answer) => void
  /** Allow a tool ("*": other tools) for the rest of the session. */
  allow?: (tool: string) => void
}

/** An open request, pinned above the composer until it is answered here, in the terminal, or withdrawn. */
export function RequestCard({ request, respond, allow }: { request: UserRequest; respond: (answer: Answer) => Promise<void>; allow?: (tool: string) => Promise<void> }) {
  const [busy, setBusy] = useState(false)
  // respond and allow report their own errors; the card stays until requestResolved removes it.
  const answer = (a: Answer) => {
    setBusy(true)
    void respond(a).finally(() => setBusy(false))
  }
  const allowFor = allow && ((tool: string) => (setBusy(true), void allow(tool).finally(() => setBusy(false))))
  const { kind } = request
  switch (kind.type) {
    case 'permission':
      return <PermissionCard key={request.id} kind={kind} busy={busy} answer={answer} allow={kind.everyTime || (kind.tool === 'run_command' && !kind.managedCommand) ? undefined : allowFor} />
    case 'question':
      return <QuestionCard kind={kind} busy={busy} answer={answer} />
    case 'plan':
      return <PlanCard kind={kind} busy={busy} answer={answer} />
  }
}

function PermissionCard({ kind, busy, answer, allow }: CardProps<'permission'>) {
  const [network, setNetwork] = useState(false)
  return (
    <section className="card" aria-label="Permission request">
      <p>
        Allow <strong>{kind.tool}</strong> <span className="mono">{kind.summary}</span>?
      </p>
      <details open={kind.tool === 'run_command' || kind.everyTime}>
        <summary className="muted">{kind.everyTime ? 'Details' : 'Input'}</summary>
        <pre>{prettyJSON(kind.inputJSON)}</pre>
      </details>
      {kind.managedCommand && (
        <label>
          <input type="checkbox" checked={network} disabled={busy} onChange={e => setNetwork(e.target.checked)} />
          Allow outbound TCP and DNS once. This command and its children could send project data to other hosts.
        </label>
      )}
      {allow && kind.managedCommand && !network && (
        <p className="muted">Session approval covers pending and future offline commands in this chat and its sub-agents, including after resume. Revoke it from More.</p>
      )}
      <div className="actions">
        <button type="button" disabled={busy} onClick={() => answer({ type: 'deny' })}>
          Deny
        </button>
        <button type="button" disabled={busy} onClick={() => answer(network ? { type: 'allow', network: true } : { type: 'allow' })}>
          {network ? 'Allow once with network' : kind.managedCommand ? 'Allow once offline' : 'Allow'}
        </button>
        {allow && kind.managedCommand && !network && (
          <button type="button" disabled={busy} onClick={() => allow('run_command')}>
            Allow run_command this session
          </button>
        )}
        {allow && !kind.managedCommand && (
          <>
            <button type="button" disabled={busy} title={`Don't ask again for ${kind.tool} in this session, its sub-agents included`} onClick={() => allow(kind.tool)}>
              Allow {kind.tool} this session
            </button>
            <button type="button" disabled={busy} title="Don't ask before any tool runs in this session. This does not grant shell access or approve questions or plans." onClick={() => allow('*')}>
              Allow all this session
            </button>
          </>
        )}
      </div>
    </section>
  )
}

function QuestionCard({ kind, busy, answer }: CardProps<'question'>) {
  const { questions } = kind
  const [chosen, setChosen] = useState<string[][]>(() => questions.map(() => []))
  const [other, setOther] = useState<string[]>(() => questions.map(() => ''))
  const at = <T,>(list: T[], i: number, value: T) => list.map((old, j) => (j === i ? value : old))
  const answers = questions.map((_, i) => [...chosen[i]!, other[i]!.trim()].filter(Boolean).join(', '))

  const pick = (question: Question, i: number, label: string) => {
    const current = chosen[i]!
    if (question.multiSelect) return setChosen(at(chosen, i, current.includes(label) ? current.filter((l) => l !== label) : [...current, label]))
    setChosen(at(chosen, i, [label]))
    setOther(at(other, i, ''))
  }
  const type = (question: Question, i: number, text: string) => {
    setOther(at(other, i, text))
    if (!question.multiSelect && text.trim()) setChosen(at(chosen, i, []))
  }

  return (
    <form
      className="card"
      aria-label="Question"
      onSubmit={(event) => {
        event.preventDefault()
        answer({ type: 'answers', answers })
      }}
    >
      {questions.map((question, i) => (
        <fieldset key={i}>
          <legend>{question.text}</legend>
          {question.options.map((option) => (
            <label key={option.label} className="option">
              <input
                type={question.multiSelect ? 'checkbox' : 'radio'}
                name={`q${i}`}
                checked={chosen[i]!.includes(option.label)}
                onChange={() => pick(question, i, option.label)}
              />
              <span>
                {option.label}
                {option.description && <span className="muted"> — {option.description}</span>}
              </span>
            </label>
          ))}
          <input
            type="text"
            aria-label={question.options.length > 0 ? `Other answer to: ${question.text}` : `Answer to: ${question.text}`}
            placeholder={question.options.length > 0 ? 'Other' : 'Your answer'}
            value={other[i]}
            onChange={(event) => type(question, i, event.target.value)}
          />
        </fieldset>
      ))}
      <div className="actions">
        <button type="submit" disabled={busy || answers.some((a) => a === '')}>
          Answer
        </button>
      </div>
    </form>
  )
}

function PlanCard({ kind, busy, answer }: CardProps<'plan'>) {
  const [feedback, setFeedback] = useState('')
  return (
    <form
      className="card"
      aria-label="Plan approval"
      onSubmit={(event) => {
        event.preventDefault()
        answer({ type: 'requestChanges', feedback: feedback.trim() })
      }}
    >
      <p>
        <strong>Approve this plan?</strong>
      </p>
      <div className="text plan">
        <Markdown remarkPlugins={[remarkGfm]} components={components}>
          {kind.plan}
        </Markdown>
      </div>
      <textarea aria-label="Changes to the plan" placeholder="Or describe the changes you want" rows={1} value={feedback} onChange={(event) => setFeedback(event.target.value)} />
      <div className="actions">
        <button type="submit" disabled={busy || feedback.trim() === ''}>
          Request changes
        </button>
        <button type="button" disabled={busy} onClick={() => answer({ type: 'approvePlan' })}>
          Approve
        </button>
      </div>
    </form>
  )
}
