import { dirname, isAbsolute, join } from 'node:path'
import { type DiscoveryHost, type Platform, platformFor } from './platform'
import { TOOL_NAMES, type ToolName, type ToolReport, type ToolSource, type ToolStatus } from './types'

// Finds tmux, claude, codex, agy and git (I1). agentd starts detached with a bare environment, so it can't
// trust its own PATH. For each tool, in order: the path you set in HussHuss; for tmux, the one bundled
// with the app; your login shell's PATH; the folders tools are usually installed in; the system's.

export const TOOL_LABEL: Record<ToolName, string> = { tmux: 'tmux', claude: 'Claude Code (claude)', codex: 'Codex (codex)', agy: 'Antigravity (agy)', git: 'git' }

const START = '__HUSSHUSS_PATH_START__'
const END = '__HUSSHUSS_PATH_END__'
/** Prints PATH between markers, so whatever rc files print around it is ignored. Valid in sh, bash, zsh and fish. */
export const SHELL_PATH_SCRIPT = `printf '%s%s%s' '${START}' "$PATH" '${END}'`

/** The folders of the PATH printed between the markers, without duplicates or empty entries; undefined when the markers aren't there. */
export function parseShellPath(output: string, delimiter = ':'): string[] | undefined {
  const start = output.lastIndexOf(START)
  if (start < 0) return undefined
  const end = output.indexOf(END, start)
  if (end < 0) return undefined
  return unique(output.slice(start + START.length, end).split(delimiter).map((d) => d.trim()).filter((d) => isAbsolute(d)))
}

/** Your login shell's PATH: interactive first, since many people set PATH in .zshrc, then a plain login shell if that fails or hangs. */
export async function readLoginShellPath(host: DiscoveryHost, platform: Platform, timeoutMs = 5000): Promise<{ path: string[] } | { error: string }> {
  const shell = platform.shell(host)
  const env: Record<string, string> = { PATH: platform.systemDirs().join(platform.pathDelimiter), TERM: 'dumb', LANG: 'en_US.UTF-8', SHELL: shell }
  for (const key of ['HOME', 'USER', 'LOGNAME']) if (host.env[key]) env[key] = host.env[key]!
  if (!env.HOME) env.HOME = host.home
  const failures: string[] = []
  for (const args of platform.loginShellArgs(SHELL_PATH_SCRIPT)) {
    const result = await host.run(shell, args, { timeoutMs, env })
    // A shell that timed out or exited non-zero may still have printed PATH (an rc file failing after it, a background job).
    const path = parseShellPath(result.stdout, platform.pathDelimiter)
    if (path?.length) return { path }
    failures.push(`\`${shell} ${args.slice(0, -1).join(' ')}\` ${result.timedOut ? `didn't finish in ${timeoutMs / 1000}s` : result.code === null ? "couldn't start" : `printed no PATH (exit ${result.code})`}`)
  }
  return { error: `Couldn't read your login shell's PATH: ${failures.join('; ')}.` }
}

export interface ResolveInput {
  override?: string
  /** tmux only: the copy bundled with the app. */
  bundled?: string
  shellDirs: string[]
  knownDirs: string[]
  systemDirs: string[]
}

/** Picks a tool's executable: override > bundled > login shell PATH > known folders > system folders. Pure, apart from `isExecutable`. */
export function resolveTool(tool: ToolName, input: ResolveInput, isExecutable: (path: string) => boolean, platform: Platform = platformFor()): ToolStatus {
  const name = platform.executableName(tool)
  const searched = unique([...input.shellDirs, ...input.knownDirs, ...input.systemDirs])
  const status = (path: string | null, source: ToolSource | null, error?: string): ToolStatus => ({
    tool,
    path,
    source,
    ...(input.override ? { override: input.override } : {}),
    ...(error ? { error } : {}),
    searched,
  })
  let overrideError: string | undefined
  if (input.override) {
    if (isExecutable(input.override)) return status(input.override, 'override')
    overrideError = `The path set for ${TOOL_LABEL[tool]} in HussHuss, ${input.override}, isn't an executable file.`
  }
  if (input.bundled && isExecutable(input.bundled)) return status(input.bundled, 'bundled', overrideError)
  const shell = new Set(input.shellDirs)
  for (const dir of searched) {
    const path = join(dir, name)
    if (isExecutable(path)) return status(path, shell.has(dir) ? 'shell' : 'known', overrideError && `${overrideError} Using ${path} instead.`)
  }
  return status(null, null, [overrideError, notFound(tool, input, searched)].filter(Boolean).join(' '))
}

function notFound(tool: ToolName, input: ResolveInput, searched: string[]): string {
  const bundled = input.bundled ? ` the copy bundled with HussHuss (${input.bundled}),` : ''
  return `${TOOL_LABEL[tool]} isn't installed, or HussHuss can't find it. Looked in${bundled} ${searched.join(', ')}. Install it, or set its path in HussHuss.`
}

/**
 * The PATH for agents and tmux panes: the found tools' folders first, Claude Code's, Codex's and agy's before the rest (codex
 * under nvm runs with the node it was installed with), then your login shell's PATH, then the system's. A tool in a system folder isn't put
 * first: that would put /usr/bin ahead of Homebrew for everything else.
 */
export function agentPath(tools: ToolStatus[], shellDirs: string[], platform: Platform = platformFor()): string {
  const system = platform.systemDirs()
  // The agent CLIs first: their folder may hold the node they need, and tmux's (often Homebrew's) may hold another.
  const first = (t: ToolStatus) => (t.tool === 'claude' || t.tool === 'codex' || t.tool === 'agy' ? 0 : 1)
  const toolDirs = [...tools].sort((a, b) => first(a) - first(b)).flatMap((t) => (t.path ? [dirname(t.path)] : [])).filter((d) => !system.includes(d))
  return unique([...toolDirs, ...shellDirs, ...system]).join(platform.pathDelimiter)
}

/** The version number in a `--version` line, e.g. "tmux 3.5a" → "3.5a", "git version 2.39.5 (Apple Git-154)" → "2.39.5". */
export function parseVersion(output: string): string | undefined {
  const line = output.split('\n').find((l) => l.trim())?.trim()
  if (!line) return undefined
  return line.match(/\d+(?:\.\d+)+[0-9A-Za-z.+-]*/)?.[0] ?? line.slice(0, 80)
}

export interface DiscoveryOptions {
  host: DiscoveryHost
  platform?: Platform
  /** The paths you set in HussHuss, read on every scan. */
  overrides: () => Partial<Record<ToolName, string>>
  /** A tmux binary bundled with the app, used unless you set your own. */
  bundledTmux?: string
  shellTimeoutMs?: number
  versionTimeoutMs?: number
}

/** Finds the tools. The login shell's PATH is read once and kept until `scan({ refreshShell: true })`. */
export class ToolDiscovery {
  private readonly platform: Platform
  private shell?: { path: string[] } | { error: string }
  private latest?: ToolReport

  constructor(private readonly options: DiscoveryOptions) {
    this.platform = options.platform ?? platformFor()
  }

  /** The last scan's result. */
  get report(): ToolReport | undefined {
    return this.latest
  }

  async scan({ refreshShell = false }: { refreshShell?: boolean } = {}): Promise<ToolReport> {
    const { host, bundledTmux } = this.options
    if (!this.shell || refreshShell) this.shell = await readLoginShellPath(host, this.platform, this.options.shellTimeoutMs)
    const shellDirs = 'path' in this.shell ? this.shell.path : []
    const overrides = this.options.overrides()
    const knownDirs = this.platform.knownDirs(host)
    const systemDirs = this.platform.systemDirs()
    const isExecutable = (path: string) => host.isExecutable(path)
    const statuses = await Promise.all(
      TOOL_NAMES.map(async (tool) => {
        const input = { override: overrides[tool], bundled: tool === 'tmux' ? bundledTmux : undefined, shellDirs, knownDirs, systemDirs }
        const status = resolveTool(tool, input, isExecutable, this.platform)
        const placeholder = status.path ? await this.platform.placeholder(tool, status.path, host) : undefined
        return placeholder ? { ...status, path: null, source: null, error: `${TOOL_LABEL[tool]} isn't installed: ${placeholder}.` } : status
      }),
    )
    const path = agentPath(statuses, shellDirs, this.platform)
    await Promise.all(statuses.map(async (status) => status.path && (status.version = await this.version(status.tool, status.path, path))))
    this.latest = {
      tools: Object.fromEntries(statuses.map((s) => [s.tool, s])) as Record<ToolName, ToolStatus>,
      shellPath: 'path' in this.shell ? this.shell.path : null,
      ...('error' in this.shell ? { shellError: this.shell.error } : {}),
      agentPath: path,
      scannedAt: Date.now(),
    }
    return this.latest
  }

  private async version(tool: ToolName, executable: string, path: string): Promise<string | undefined> {
    const { host } = this.options
    const result = await host.run(executable, this.platform.versionArgs(tool), { timeoutMs: this.options.versionTimeoutMs ?? 3000, env: { PATH: path, HOME: host.home, LANG: 'en_US.UTF-8' } })
    return result.code === 0 ? parseVersion(result.stdout) : undefined
  }
}

function unique(items: string[]): string[] {
  return [...new Set(items)]
}
