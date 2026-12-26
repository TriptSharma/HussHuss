import { memo, useEffect, useState } from 'react'
import { elapsed, type Timing } from './performance'
import { duration } from './transcript'

/** Local clock only. Replaying the transcript reconstructs the same totals after a restart. */
export const Performance = memo(function Performance({ timing }: { timing: Timing }) {
  const [, tick] = useState(0)
  const live = !!timing.active
  useEffect(() => {
    if (!live) return
    const timer = setInterval(() => tick(n => n + 1), 1000)
    return () => clearInterval(timer)
  }, [live])
  const t = elapsed(timing, Date.now())
  // CLI model time can include tool waits. Don't stack overlapping measurements.
  const model = Math.min(t.model, Math.max(0, t.wall - t.tools - t.waiting))
  const rows = [
    ['Tools', t.tools],
    ['Model estimate', model],
    ['Waiting for input', t.waiting],
    ['Other / unreported', t.wall - t.tools - t.waiting - model],
  ] as const
  return (
    <details className="performance">
      <summary>
        Performance · {duration(t.wall)} active · {duration(t.tools)} tools · {t.modelCalls ? duration(t.model) + ' model' : 'model time unavailable'}
      </summary>
      {rows.map(([label, ms]) => (
        <div key={label}>
          <span>{label}</span>
          <progress aria-label={label} value={ms} max={t.wall || 1} />
          <span>{duration(ms)}</span>
          <span>{Math.round(100 * ms / (t.wall || 1))}%</span>
        </div>
      ))}
      <p>{t.modelCalls ? t.modelCalls + ' reported model calls · ' : ''}{t.toolCalls} tool calls · {t.errors} failed · {t.flagged} commands with possible polling or delays</p>
      <p className="muted">Idle gaps are excluded. Parallel tools count once. Model time is reported by the CLI and capped in the chart to avoid overlap.</p>
    </details>
  )
})
