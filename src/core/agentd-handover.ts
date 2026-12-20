import { statSync } from 'node:fs'
import type { AgentdHello } from './ui-protocol'

// What the window does with an agentd it finds (I5, docs/PLATFORMS.md §3.4). Agents outlive agentd, and
// their runners reconnect to the next one (T20); that works only while both speak the same runner protocol.

export type Handover =
  /** It's this build's: use it. */
  | { action: 'adopt' }
  /** Another build that speaks our runner protocol, or one with no agents running: quit it and start ours; its agents reattach. */
  | { action: 'replace' }
  /** Another build whose runners we couldn't talk to, with agents running: use it until they've all stopped, then replace it. */
  | { action: 'wait'; running: number }

/**
 * `ours`: this build's stamp and runner protocol. `theirs`: the found agentd's hello. `running`: its agents
 * still running, for an agentd from before I5 whose hello doesn't say (from its agent list).
 */
export function handover(ours: { stamp: string; runnerProtocol: number }, theirs: AgentdHello, running?: number): Handover {
  if (theirs.stamp === ours.stamp) return { action: 'adopt' }
  if ((theirs.runnerProtocol ?? 1) === ours.runnerProtocol) return { action: 'replace' }
  const count = theirs.running ?? running ?? 0
  return count > 0 ? { action: 'wait', running: count } : { action: 'replace' }
}

/**
 * For agentd: a check that its own app is still the one at its path. An update replaces the bundle under a
 * running agentd (src/core/update/install.ts); a runner it then started would come from the new build, whose
 * runner protocol may differ. So it refuses new runners until the new app has replaced it.
 * `executable`: process.execPath, inside the bundle when packaged.
 */
export function bundleGuard(executable: string, stat: (path: string) => { ino: number; dev: number } | undefined = (path) => statSync(path, { throwIfNoEntry: false })): () => string | undefined {
  const start = stat(executable)
  return () => {
    const now = stat(executable)
    if (!start || (now && now.ino === start.ino && now.dev === start.dev)) return undefined
    return 'HussHuss was updated: new agents start once the new version has taken over. Open HussHuss to finish the update (if agents are running, it finishes when they stop).'
  }
}
