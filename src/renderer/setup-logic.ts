import type { DoctorCheck, DoctorReport, FixAction } from '../preload/api'

// The setup screen's decisions (I2), kept pure so they're unit-tested.

/** localStorage key: set once you've clicked Start with everything needed in place. */
export const SETUP_COMPLETED = 'setupCompleted'

/**
 * Whether the window opens on the setup screen: on first launch, until you've finished it once, and later whenever no
 * agent CLI is usable. When the checks failed to run (agentd didn't answer), only a first launch shows it.
 */
export function shouldShowSetup(completedOnce: boolean, report: DoctorReport | undefined): boolean {
  if (!completedOnce) return true
  return report !== undefined && !report.ready
}

/** How a line reads: passed, failed (needed), a warning, or not needed (a second CLI that isn't installed). */
export type LineState = 'pass' | 'fail' | 'warn' | 'optional'

export function lineState(check: DoctorCheck): LineState {
  if (check.status === 'ok') return 'pass'
  if (check.status === 'warning') return 'warn'
  return check.required ? 'fail' : 'optional'
}

/** The fixes to offer on a line. A line that passes only keeps Choose path… (and Sign in again, for a sign-in, and Update, for a CLI with a newer version). */
export function lineActions(check: DoctorCheck): FixAction[] {
  if (check.status !== 'ok') return check.actions
  return check.actions.filter((action) => action.kind === 'choosePath' || action.kind === 'signIn' || action.kind === 'geminiKey' || action.kind === 'update')
}

/** The update fix of CLI `cli`'s line, when the checklist offers one. */
export const updateAction = (report: DoctorReport, cli: string): FixAction | undefined => report.checks.find((c) => c.id === cli)?.actions.find((a) => a.kind === 'update')

const NAMES = { claude: 'Claude Code', codex: 'Codex', agy: 'Antigravity' } as const

/** The sentence above the Start button. */
export function summary(report: DoctorReport): string {
  const missing = report.checks.filter((c) => c.required && c.status === 'missing' && (c.id === 'tmux' || c.id === 'git')).map((c) => c.title)
  if (report.ready) return `Ready. You can start chats with ${report.usable.map((cli) => NAMES[cli]).join(report.usable.length > 2 ? ', ' : ' and ')}.`
  const parts: string[] = []
  if (missing.length) parts.push(`HussHuss needs ${missing.join(' and ')}`)
  if (report.usable.length === 0) parts.push('install and sign in to Claude Code, Codex or Antigravity (one is enough)')
  const text = parts.join(', and ')
  return text.charAt(0).toUpperCase() + text.slice(1) + '.'
}
