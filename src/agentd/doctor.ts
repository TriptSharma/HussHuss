import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { hasGeminiKey, writeGeminiKey } from '../core/agent/agy/key'
import { AGENT_CLIS, type AgentCli, type DoctorReport, type InstallContext, SIGN_IN_STATUS_ARGS, type SignIn, diagnose, findAction, parseClaudeSignIn, parseCodexSignIn } from '../core/doctor'
import type { DiscoveryHost } from '../core/tools'
import { type CliUpdate, cliInstall, cliUpdate, latestUrl, readLatest, updateCommand } from '../core/update/cli'
import { platformFor } from '../core/tools/platform'
import type { ToolReport } from '../core/tools/types'
import type { ToolsHost } from './tools'

// agentd's `doctor` request (I2): the tool scan plus each installed CLI's sign-in status, as a checklist. It runs only
// when asked, never at startup, so a slow CLI can't hold agentd up.

/** How long a CLI's sign-in check may take. */
export const SIGN_IN_TIMEOUT_MS = 10_000

/** A setup terminal's id: its tmux window carries it in `@agent`, so `openTerminal` can show it like an agent's. */
export const SETUP_TERMINAL_PREFIX = 'setup-'

/** How long looking up a CLI's latest version may take. */
export const LATEST_TIMEOUT_MS = 15_000

export const setupTerminalID = (check: string, action: string) => `${SETUP_TERMINAL_PREFIX}${check}-${action}`

export class AgentdDoctor {
  private latest?: DoctorReport
  /** What the last update check found, per CLI: the latest version and its update command, for the executable it was read for. */
  private newest: Partial<Record<AgentCli, { path: string; latest: string; command: string }>> = {}
  /** Where an executable really is, symlinks followed: it tells how the CLI was installed. Replaced in tests. */
  realPath = (path: string): string => {
    try {
      return realpathSync(path)
    } catch {
      return path
    }
  }

  constructor(
    private readonly tools: ToolsHost,
    private readonly host: DiscoveryHost,
    private readonly timeoutMs = SIGN_IN_TIMEOUT_MS,
    /** HussHuss's own Codex folder (T46): Codex's sign-in is checked, and done, there, as its agents run. */
    private readonly codexHome?: string,
    /** HussHuss's own agy folder (G4): holds the Gemini API key its agents sign in with. */
    private readonly agyHome?: string,
  ) {}

  /** The checklist now; with `rescan`, after looking for the tools again (Check again). */
  async run(rescan = false): Promise<DoctorReport> {
    const report = rescan ? await this.tools.rescan() : this.tools.report()
    const signIns: Partial<Record<AgentCli, SignIn>> = {}
    await Promise.all(AGENT_CLIS.map(async (cli) => report.tools[cli].path && (signIns[cli] = await this.signIn(cli, report.tools[cli].path, report))))
    this.latest = diagnose(report, signIns, this.installContext(report))
    return this.latest
  }

  /**
   * The CLIs with a newer version than the one found. With `check`, looks the latest versions up online first
   * (src/core/update/cli.ts); a lookup that fails (offline, an error) is skipped quietly and keeps what it found before.
   * Without, compares the last lookup with the tools found now, so an update that has run drops out after a rescan.
   */
  async updates(check = false, fetcher: typeof fetch = fetch): Promise<CliUpdate[]> {
    const report = this.tools.report()
    if (check) await Promise.all(AGENT_CLIS.map((cli) => this.lookUp(cli, report.tools[cli].path, fetcher)))
    return this.known(report)
  }

  private async lookUp(cli: AgentCli, path: string | null, fetcher: typeof fetch): Promise<void> {
    const install = path ? cliInstall(cli, this.realPath(path)) : undefined
    const url = install && latestUrl(cli, install)
    if (!path || !install || !url) return void delete this.newest[cli]
    try {
      const response = await fetcher(url, { headers: { Accept: 'application/json', 'User-Agent': 'HussHuss-updater' }, signal: AbortSignal.timeout(LATEST_TIMEOUT_MS) })
      const latest = response.ok ? readLatest(install, await response.json()) : undefined
      if (latest) this.newest[cli] = { path, latest, command: updateCommand(cli, path, install) }
    } catch {
      // offline or a bad answer: the next check tries again
    }
  }

  private known(report: ToolReport): CliUpdate[] {
    return AGENT_CLIS.flatMap((cli) => {
      const found = this.newest[cli]
      const status = report.tools[cli]
      const update = found && found.path === status.path ? cliUpdate(cli, status.version, found.latest, found.command) : undefined
      return update ? [update] : []
    })
  }

  /** The command of a fix, from the last checklist (or a new one): only commands agentd itself offered are ever run. */
  async command(check: string, action: string): Promise<string> {
    const found = findAction(this.latest ?? (await this.run()), check, action)
    if (!found || (found.kind !== 'install' && found.kind !== 'signIn' && found.kind !== 'update')) throw new Error(`There's no command ${action} for ${check}`)
    return found.command
  }

  /** The environment of the sign-in checks and setup terminals: the agents' PATH, so a CLI under nvm finds its node. */
  environment(report: ToolReport): Record<string, string> {
    const env: Record<string, string> = { PATH: report.agentPath, LANG: 'en_US.UTF-8', TERM: 'xterm-256color' }
    for (const key of ['HOME', 'USER', 'LOGNAME', 'SHELL']) {
      const value = this.host.env[key]
      if (value) env[key] = value
    }
    env.HOME ??= this.host.home
    if (this.codexHome) env.CODEX_HOME = this.codexHome
    return env
  }

  /** The user's login shell, for setup terminals. */
  shell(): string {
    return platformFor().shell(this.host)
  }

  /** Stores the Gemini API key agy's agents use. Resolves with the new checklist; the key goes no further. */
  async setGeminiKey(key: string): Promise<DoctorReport> {
    if (!this.agyHome) throw new Error("this agentd has no folder for Antigravity's key")
    writeGeminiKey(this.agyHome, key)
    return this.run()
  }

  private async signIn(cli: AgentCli, path: string, report: ToolReport): Promise<SignIn> {
    // agy has no usable sign-in status: what matters is whether a key is stored.
    if (cli === 'agy') return { state: this.agyHome && hasGeminiKey(this.agyHome) ? 'signedIn' : 'signedOut' }
    const result = await this.host.run(path, SIGN_IN_STATUS_ARGS[cli], { timeoutMs: this.timeoutMs, env: this.environment(report) })
    return cli === 'claude' ? parseClaudeSignIn(result) : parseCodexSignIn(result)
  }

  /** npm and Homebrew, when they're on the agents' PATH: their install commands are offered too. */
  private installContext(report: ToolReport): InstallContext {
    const platform = platformFor()
    const find = (name: string) => report.agentPath.split(platform.pathDelimiter).map((dir) => join(dir, name)).find((path) => this.host.isExecutable(path))
    return { npm: find('npm'), brew: find('brew'), codexHome: this.codexHome, updates: this.known(report) }
  }
}

/**
 * The tmux window command for a setup terminal: runs `command` in the user's login shell, interactive so their rc files
 * set PATH as in their own terminal, then says how it went. tmux keeps the pane after it exits (`remain-on-exit`).
 */
export function setupCommand(shell: string, command: string): string[] {
  const script = [
    '"$0" -l -i -c "$1"',
    'status=$?',
    'echo',
    'if [ $status -eq 0 ]; then echo "Finished. Go back to HussHuss and click Check again."; else echo "Exited with status $status."; fi',
  ].join('; ')
  return ['/bin/sh', '-c', script, shell, command]
}
