import { useState } from 'react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { Answer, Question, RequestKind, UserRequest } from '../core/agent/interface'
import { components, prettyJSON } from './ChatItem'

interface CardProps<K extends RequestKind['type']> {
  kind: Extract<RequestKind, { type: K }>
  busy: boolean
  answer: (answer: Answer) => void
}

/** An open request, pinned above the composer until it is answered here, in the terminal, or withdrawn. */
export function RequestCard({ request, respond }: { request: UserRequest; respond: (answer: Answer) => Promise<void> }) {
  const [busy, setBusy] = useState(false)
  // respond reports its own errors; the card stays until requestResolved removes it.
  const answer = (a: Answer) => {
    setBusy(true)
    void respond(a).finally(() => setBusy(false))
  }
  const { kind } = request
  switch (kind.type) {
    case 'permission':
      return <PermissionCard kind={kind} busy={busy} answer={answer} />
    case 'question':
      return <QuestionCard kind={kind} busy={busy} answer={answer} />
    case 'plan':
      return <PlanCard kind={kind} busy={busy} answer={answer} />
  }
}

function PermissionCard({ kind, busy, answer }: CardProps<'permission'>) {
  return (
    <section className="card" aria-label="Permission request">
      <p>
        Allow <strong>{kind.tool}</strong> <span className="mono">{kind.summary}</span>?
      </p>
      <details>
        <summary className="muted">Input</summary>
        <pre>{prettyJSON(kind.inputJSON)}</pre>
      </details>
      <div className="actions">
        <button type="button" disabled={busy} onClick={() => answer({ type: 'deny' })}>
          Deny
        </button>
        <button type="button" disabled={busy} onClick={() => answer({ type: 'allow' })}>
          Allow
        </button>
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
