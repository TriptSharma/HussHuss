import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { CLI_LABEL, type DoctorCheck, type DoctorReport } from '../core/doctor'
import { Tmux } from '../core/tmux/tmux'
import { type DiscoveryHost, TOOL_NAMES, type ToolName, type ToolReport, setCurrentTools } from '../core/tools'
import { UiClient, UiError } from '../core/ui-client'
import { AgentdDoctor } from './doctor'
import { AgentdTools, type OverrideStore } from './tools'

// The user check from a shell (I7, scripts/doctor.sh): the setup screen's checklist without the window. It asks the
// running agentd (`doctor`, then `tools`) when one answers, so you see exactly what the app sees; otherwise it runs the
// same code here (AgentdTools and AgentdDoctor), with the tool paths you set in HussHuss read from the store, read-only.

export interface CheckResult {
  report: DoctorReport
  tools: ToolReport
  /** Where the answers came from: the running agentd, or this process. */
  source: 'agentd' | 'local'
  /** Why the running agentd wasn't used, when it answered but couldn't run the checks (an older build). */
  note?: string
}

/** The checklist from the agentd listening on `socket`, or undefined when none answers. Errors other than "nobody's there" are thrown. */
export async function checkViaAgentd(socket: string): Promise<CheckResult | undefined> {
  const client = await UiClient.connect(socket, { agents() {}, backlog() {}, entry() {}, closed() {} }).catch(() => undefined)
  if (!client) return undefined
  try {
    // Check again: a fresh scan, as the setup screen's button does. It changes nothing else.
    const report = (await client.call({ type: 'doctor', rescan: true })) as DoctorReport | undefined
    // An agentd from before I2 answers requests it doesn't know with an empty result.
    if (!Array.isArray(report?.checks)) throw new OlderAgentdError("it doesn't know the doctor request")
    const tools = (await client.call({ type: 'tools' })) as ToolReport | undefined
    if (!tools?.tools) throw new OlderAgentdError("it doesn't know the tools request")
    return { report, tools, source: 'agentd' }
  } finally {
    client.close()
  }
}

/** The tool paths set in HussHuss, read from agentd's store without changing it. None when there's no store yet. */
export function readOverrides(storePath: string): Partial<Record<ToolName, string>> {
  if (!existsSync(storePath)) return {}
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(storePath, { readOnly: true })
    const rows = db.prepare("SELECT key, value FROM app_setting WHERE key LIKE 'tool_override.%'").all() as { key: string; value: string }[]
    return Object.fromEntries(rows.map((r) => [r.key.slice('tool_override.'.length), r.value]).filter(([tool]) => (TOOL_NAMES as string[]).includes(tool!)))
  } catch {
    return {} // a store from before I1 has no app_setting table
  } finally {
    db?.close()
  }
}

/** The checklist computed here, the way agentd would: the same discovery (with the bundled tmux, if any) and the same doctor. */
export async function checkLocally(options: { host: DiscoveryHost; overrides: Partial<Record<ToolName, string>>; bundledTmux?: string; signInTimeoutMs?: number; codexHome?: string; agyHome?: string }): Promise<CheckResult> {
  const store: OverrideStore = { toolOverrides: () => options.overrides, setToolOverride: () => undefined }
  const tools = new AgentdTools(store, options.host, () => undefined, { bundledTmux: options.bundledTmux })
  const scanned = await tools.start()
  const report = await new AgentdDoctor(tools, options.host, options.signInTimeoutMs, options.codexHome, options.agyHome).run()
  return { report, tools: scanned, source: 'local' }
}

/** Agentd answered but couldn't run `doctor` (a build from before I2): the local check is used, and this says why. */
export const olderAgentdNote = (error: unknown) =>
  `The running HussHuss helper (agentd) couldn't run the checks (${error instanceof Error ? error.message : String(error)}), so they ran here instead. If it's from an older build, quitting and reopening HussHuss replaces it.`

/** An agentd too old to answer, or that refused (e.g. still looking for its tools): run the checks here instead. */
export class OlderAgentdError extends Error {}

export const isOlderAgentd = (error: unknown) => error instanceof OlderAgentdError || (error instanceof UiError && error.code !== 'disconnected')

/**
 * Starts a throwaway tmux server with the app's config on its own socket, types a command into it and reads the output back,
 * then kills it. The app's own server (`-L husshuss`) is never touched. Uses the environment agents get (cleanEnvironment()),
 * with the bundled tmux's terminfo when that's the tmux in use.
 */
export async function tmuxSelfTest(tools: ToolReport, config: string, socket = `husshuss-selftest-${process.pid}`): Promise<DoctorCheck> {
  const check: DoctorCheck = { id: 'tmux', title: 'tmux self-test', status: 'ok', message: '', required: true, actions: [] }
  const path = tools.tools.tmux.path
  if (!path) return { ...check, status: 'missing', message: 'Skipped: no tmux.' }
  setCurrentTools(tools) // cleanEnvironment() takes the agents' PATH and TERMINFO_DIRS from it
  const tmux = new Tmux(config, socket, path)
  try {
    await tmux.run(['new-session', '-d', '-s', 't', '-x', '120', '-y', '30'])
    await tmux.run(['send-keys', '-t', 't', 'echo "selftest-$TERM-ok"', 'Enter'])
    for (let i = 0; i < 25; i++) {
      const screen = await tmux.run(['capture-pane', '-p', '-t', 't'])
      const found = /^selftest-(\S*)-ok$/m.exec(screen)
      if (found) return { ...check, message: `Started a test server, typed into it and read the output back (TERM=${found[1]}).` }
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    return { ...check, status: 'missing', message: "Started a test server, but couldn't read back what was typed into it." }
  } catch (error) {
    return { ...check, status: 'missing', message: `Couldn't start a test server: ${error instanceof Error ? error.message : String(error)}` }
  } finally {
    await tmux.run(['kill-server']).catch(() => undefined)
  }
}

const MARK: Record<DoctorCheck['status'], string> = { ok: 'PASS', missing: 'FAIL', warning: 'WARN' }

/** The checklist as text: one line per check, then its fixes. Optional lines that aren't there say SKIP, as the setup screen's "–". */
export function formatChecks(checks: DoctorCheck[], color = false): string[] {
  const paint = (status: DoctorCheck['status'] | 'skip', text: string) => (!color ? text : `\x1b[${status === 'ok' ? 32 : status === 'missing' ? 31 : status === 'warning' ? 33 : 90}m${text}\x1b[0m`)
  const lines: string[] = []
  for (const check of checks) {
    const skip = check.status === 'missing' && !check.required
    const mark = skip ? 'SKIP' : MARK[check.status]
    lines.push(`  ${paint(skip ? 'skip' : check.status, mark.padEnd(4))}  ${check.title}: ${check.message}`)
    if (check.status === 'ok') continue
    for (const action of check.actions) {
      if (action.kind === 'install' || action.kind === 'signIn') lines.push(`        ${action.label}: ${action.command}`)
      if (action.kind === 'geminiKey') lines.push(`        Get a Gemini API key at ${action.url}, then paste it in HussHuss › Setup…`)
      if (action.kind === 'choosePath') lines.push(`        Or set its path: HussHuss › Setup… › Choose path…`)
    }
  }
  return lines
}

/** The closing line, matching the setup screen's summary. */
export function summary(report: DoctorReport, selfTest?: DoctorCheck): string {
  if (selfTest && selfTest.status !== 'ok') return 'Not ready: tmux failed its self-test.'
  if (report.ready) return `Ready. You can start chats with ${report.usable.map((cli) => CLI_LABEL[cli]).join(' and ')}.`
  const failed = report.checks.filter((check) => check.required && check.status === 'missing').map((check) => check.title)
  return `Not ready: ${failed.join(', ') || 'see above'}.`
}
