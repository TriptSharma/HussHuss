import { useEffect, useState } from 'react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { AgentInfo } from '../preload/api'
import { components } from './ChatItem'
import { diffLineKind, diffLines } from './diff'

type Outcome = { text: string; error?: boolean }

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** Merges waiting for your review (T28), one at a time: the completion report beside the diff. */
export function ReviewQueue({ agents, initial }: { agents: AgentInfo[]; initial?: string }) {
  const waiting = agents.filter((a) => a.pendingMerge)
  const [current, setCurrent] = useState(initial)
  const [outcome, setOutcome] = useState<Outcome>()
  const shown = waiting.find((a) => a.pendingMerge!.id === current) ?? waiting[0]
  const name = (id: string) => agents.find((a) => a.id === id)?.name ?? id
  return (
    <main className="chat">
      <header className="titlebar">
        Review <span className="muted">· {waiting.length ? `${waiting.length} waiting` : 'nothing waiting'}</span>
      </header>
      <div className="review">
        {outcome && <p className={outcome.error ? 'notice error' : 'notice'}>{outcome.text}</p>}
        {waiting.length > 1 && (
          <nav className="review-tabs" aria-label="Waiting for review">
            {waiting.map((a) => (
              <button key={a.id} type="button" aria-pressed={a === shown} onClick={() => setCurrent(a.pendingMerge!.id)}>
                {a.name}
              </button>
            ))}
          </nav>
        )}
        {shown ? (
          <Review key={`${shown.pendingMerge!.id}:${shown.pendingMerge!.report.id}`} agent={shown} by={name(shown.pendingMerge!.by)} decided={setOutcome} />
        ) : (
          <p className="muted">Nothing is waiting for your review.</p>
        )}
      </div>
    </main>
  )
}

function Review({ agent, by, decided }: { agent: AgentInfo; by: string; decided: (outcome: Outcome) => void }) {
  const pending = agent.pendingMerge!
  const { report } = pending
  const [diff, setDiff] = useState<string>()
  const [rejected, setRejected] = useState<number[]>([])
  const [feedback, setFeedback] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let live = true
    window.husshuss.reviewDiff(pending.id).then(
      (text) => live && setDiff(text),
      (error: unknown) => live && setDiff(`Couldn't load the diff: ${message(error)}`),
    )
    return () => void (live = false)
  }, [pending.id, report.id])
  const toggle = (i: number) => setRejected((list) => (list.includes(i) ? list.filter((x) => x !== i) : [...list, i]))
  const decide = (approve: boolean) => {
    setBusy(true)
    window.husshuss
      .decideReview(pending.id, report.id, approve, feedback, rejected)
      .then(
        (text) => decided({ text }),
        (error: unknown) => decided({ text: message(error), error: true }),
      )
      .finally(() => setBusy(false))
  }
  return (
    <div className="review-body">
      <section className="card report-card" aria-label="Completion report">
        <p>
          <strong>{agent.name}</strong>{' '}
          <span className="muted">
            {pending.branch} into {pending.into}, asked by {by}
          </span>
        </p>
        <p className="label">Goal</p>
        <p>{report.goal}</p>
        <p className="label">Approach</p>
        <div className="text">
          <Markdown remarkPlugins={[remarkGfm]} components={components}>
            {report.approach}
          </Markdown>
        </div>
        <p className="label">Assumptions</p>
        {report.assumptions.length ? (
          <ul className="assumptions">
            {report.assumptions.map((text, i) => (
              <li key={i} className={rejected.includes(i) ? 'rejected' : undefined}>
                <span>{text}</span>
                <button type="button" aria-pressed={rejected.includes(i)} onClick={() => toggle(i)}>
                  {rejected.includes(i) ? 'Rejected' : 'Reject'}
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p>None</p>
        )}
        <textarea aria-label="Changes to ask for" placeholder="Changes to ask for" value={feedback} onChange={(e) => setFeedback(e.target.value)} />
        <div className="actions">
          <button type="button" disabled={busy || (!feedback.trim() && rejected.length === 0)} onClick={() => decide(false)}>
            Request changes
          </button>
          <button
            type="button"
            disabled={busy || rejected.length > 0}
            title={rejected.length ? 'You rejected an assumption: request changes instead' : `Merge ${pending.branch} into ${pending.into}`}
            onClick={() => decide(true)}
          >
            {busy ? 'Working…' : 'Approve and merge'}
          </button>
        </div>
      </section>
      <div className="diff" aria-label="Diff">
        <pre>
          {diff === undefined
            ? 'Loading…'
            : diff
              ? diffLines(diff).map((line, i) => (
                  <span key={i} className={`line ${diffLineKind(line)}`}>
                    {line || ' '}
                  </span>
                ))
              : 'No changes.'}
        </pre>
      </div>
    </div>
  )
}
