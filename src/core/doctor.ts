import type { ToolName, ToolReport } from './tools/types'
import type { CliUpdate } from './update/cli'

// The setup checks (I2): agentd's `doctor` request turns the tool scan (I1) and each CLI's sign-in status into a
// checklist, with the fixes for each line. The window's setup screen only renders it, and so can setup.sh's user check
// (I7). Commands are chosen here, per platform (PLATFORMS.md §6); macOS is the only one filled in.

export type CheckID = 'tmux' | 'git' | 'claude' | 'claude-signin' | 'codex' | 'codex-signin' | 'agy' | 'agy-signin' | 'app-location'

export type CheckStatus = 'ok' | 'missing' | 'warning'

/** The agent CLIs: at least one must be installed and signed in. */
export type AgentCli = 'claude' | 'codex' | 'agy'

/** The CLIs whose sign-in is asked of the CLI itself. agy's is whether a Gemini API key is stored (G4). */
export type LoginCli = Exclude<AgentCli, 'agy'>

export const AGENT_CLIS: readonly AgentCli[] = ['claude', 'codex', 'agy']

export type FixAction =
  /** A command to run in a terminal the user watches (`terminal`), or to copy. `id` names it for `runFix`. `update` updates an installed CLI (src/core/update/cli.ts). */
  | { kind: 'install' | 'signIn' | 'update'; id: string; label: string; command: string }
  /** Pick the tool's executable with a file picker; sets HussHuss's path for it (`setToolOverride`). */
  | { kind: 'choosePath'; id: string; label: string; tool: ToolName }
  /** The setup screen asks for the Gemini API key (a password field, sent to agentd, never read back); `url` is where to get one. */
  | { kind: 'geminiKey'; id: string; label: string; url: string }
  /** The window moves the app into Applications (`app.moveToApplicationsFolder()`). */
  | { kind: 'moveToApplications'; id: string; label: string }

export interface DoctorCheck {
  id: CheckID
  title: string
  status: CheckStatus
  /** One or two sentences: what was found, or what's wrong. */
  message: string
  /** Needed before HussHuss can start a chat. A CLI isn't, once the other one is usable. */
  required: boolean
  path?: string
  version?: string
  actions: FixAction[]
}

export interface DoctorReport {
  checks: DoctorCheck[]
  /** tmux and git are there, and at least one CLI is installed and not signed out. */
  ready: boolean
  /** The CLIs a chat can be started with now. */
  usable: AgentCli[]
  /** When it was checked, in ms since 1970. */
  checkedAt: number
}

/** What a CLI's sign-in check found. `unknown` when the check timed out or said something unexpected. */
export interface SignIn {
  state: 'signedIn' | 'signedOut' | 'unknown'
  /** E.g. "claude.ai" or "Logged in using ChatGPT". */
  detail?: string
}

/** The arguments that print a CLI's sign-in status. */
export const SIGN_IN_STATUS_ARGS: Record<LoginCli, string[]> = { claude: ['auth', 'status', '--json'], codex: ['login', 'status'] }

/** Reads `claude auth status --json`: JSON with `loggedIn` (exit 1 when signed out). */
export function parseClaudeSignIn(result: { stdout: string; code: number | null; timedOut: boolean }): SignIn {
  if (result.timedOut) return { state: 'unknown', detail: "Claude Code didn't answer in time" }
  try {
    const status = JSON.parse(result.stdout.slice(result.stdout.indexOf('{'))) as { loggedIn?: unknown; authMethod?: unknown }
    if (typeof status.loggedIn === 'boolean') return status.loggedIn ? { state: 'signedIn', detail: typeof status.authMethod === 'string' ? status.authMethod : undefined } : { state: 'signedOut' }
  } catch {
    // not JSON: an old Claude Code without `auth status`
  }
  return { state: 'unknown', detail: "Claude Code's sign-in status couldn't be read" }
}

/** Reads `codex login status`: exits 0 when signed in, prints "Not logged in" (to stderr) and exits 1 when not. */
export function parseCodexSignIn(result: { stdout: string; stderr?: string; code: number | null; timedOut: boolean }): SignIn {
  if (result.timedOut) return { state: 'unknown', detail: "Codex didn't answer in time" }
  const text = `${result.stdout}\n${result.stderr ?? ''}`.trim()
  if (/not logged in/i.test(text)) return { state: 'signedOut' }
  if (result.code === 0) return { state: 'signedIn', detail: text.split('\n')[0] || undefined }
  return { state: 'unknown', detail: "Codex's sign-in status couldn't be read" }
}

export const CLI_LABEL: Record<AgentCli, string> = { claude: 'Claude Code', codex: 'Codex', agy: 'Antigravity' }

/** What the platform offers for installing: whether npm and Homebrew were found on the agents' PATH. */
export interface InstallContext {
  npm?: string
  brew?: string
  /** HussHuss's own Codex folder (T46): its agents' login, apart from the user's `~/.codex`. */
  codexHome?: string
  /** The CLIs with a newer version, from the updater's last check: their lines offer the update. */
  updates?: CliUpdate[]
}

export const GEMINI_KEY_URL = 'https://aistudio.google.com/apikey'

/** The official install commands (checked 2026-12 against code.claude.com/docs/en/setup and github.com/openai/codex). */
function installActions(tool: ToolName, context: InstallContext): FixAction[] {
  const actions: FixAction[] = []
  const add = (id: string, label: string, command: string) => actions.push({ kind: 'install', id, label, command })
  if (tool === 'claude') {
    add('install', 'Install', 'curl -fsSL https://claude.ai/install.sh | bash')
    if (context.npm) add('install-npm', 'Install with npm', 'npm install -g @anthropic-ai/claude-code')
    if (context.brew) add('install-brew', 'Install with Homebrew', 'brew install --cask claude-code')
  }
  if (tool === 'codex') {
    add('install', 'Install', 'curl -fsSL https://chatgpt.com/codex/install.sh | sh')
    if (context.npm) add('install-npm', 'Install with npm', 'npm install -g @openai/codex')
    if (context.brew) add('install-brew', 'Install with Homebrew', 'brew install --cask codex')
  }
  // agy: the Homebrew cask's wrapper is /opt/homebrew/bin/agy; the script installs to ~/.local/bin/agy.
  if (tool === 'agy') {
    add('install', 'Install', 'curl -fsSL https://antigravity.google/cli/install.sh | bash')
    if (context.brew) add('install-brew', 'Install with Homebrew', 'brew install --cask antigravity-cli')
  }
  // Opens Apple's installer for the Command Line Tools, which bring git.
  if (tool === 'git') add('install', 'Install', 'xcode-select --install')
  // tmux comes inside the app (I3); a missing one means a development build or a broken bundle.
  if (tool === 'tmux' && context.brew) add('install-brew', 'Install with Homebrew', 'brew install tmux')
  return actions
}

/** One shell word: left bare when safe, single-quoted otherwise (a path may have spaces). Same rule as tmux's `shellQuote`; no Node imports here, so the renderer can use this file. */
const shellWord = (arg: string) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`)

const choosePath = (tool: ToolName): FixAction => ({ kind: 'choosePath', id: 'choose-path', label: 'Choose path…', tool })

/** The sign-in command, run with the CLI found: Claude Code's `auth login` and Codex's `login` open the browser. */
function signInAction(cli: LoginCli, path: string, codexHome?: string): FixAction {
  const args = cli === 'claude' ? ['auth', 'login'] : ['login']
  const env = cli === 'codex' && codexHome ? `CODEX_HOME=${shellWord(codexHome)} ` : ''
  return { kind: 'signIn', id: 'sign-in', label: 'Sign in', command: env + [path, ...args].map(shellWord).join(' ') }
}

const keyAction = (): FixAction => ({ kind: 'geminiKey', id: 'gemini-key', label: 'Enter Gemini API key…', url: GEMINI_KEY_URL })

/** The checklist from a tool scan and the sign-in checks of the CLIs that are installed. */
export function diagnose(report: ToolReport, signIns: Partial<Record<AgentCli, SignIn>>, context: InstallContext = {}, now = Date.now()): DoctorReport {
  const { tools } = report
  const usable = AGENT_CLIS.filter((cli) => tools[cli].path && signIns[cli]?.state !== 'signedOut')
  const checks: DoctorCheck[] = []
  const found = (tool: ToolName) => {
    const status = tools[tool]
    const where = status.source === 'bundled' ? 'comes with HussHuss' : status.source === 'override' ? `is at your path, ${status.path}` : `is at ${status.path}`
    return `${status.version ? `${status.version} ` : ''}${where}.${status.error ? ` ${status.error}` : ''}`
  }
  const toolCheck = (tool: ToolName, title: string, required: boolean): DoctorCheck => {
    const status = tools[tool]
    if (status.path) return { id: tool, title, status: 'ok', message: found(tool), required, path: status.path, version: status.version, actions: [choosePath(tool)] }
    return { id: tool, title, status: 'missing', message: status.error ?? `${title} isn't installed.`, required, actions: [...installActions(tool, context), choosePath(tool)] }
  }

  checks.push(toolCheck('tmux', 'tmux', true))
  checks.push(toolCheck('git', 'git', true))
  for (const cli of AGENT_CLIS) {
    const label = CLI_LABEL[cli]
    const others = AGENT_CLIS.filter((c) => c !== cli)
    // Only one CLI is needed: the others are optional once one works.
    const required = !others.some((c) => usable.includes(c))
    const check = toolCheck(cli, label, required)
    const update = context.updates?.find((u) => u.cli === cli)
    if (check.status === 'ok' && update) {
      check.message += ` ${update.latest} is available.`
      check.actions.unshift({ kind: 'update', id: 'update', label: `Update to ${update.latest}`, command: update.command })
    }
    if (check.status === 'missing') check.message = `${label} isn't installed, or HussHuss can't find it.${required ? ' Install Claude Code or Codex (or Antigravity): HussHuss needs at least one.' : ' Optional: you can use ' + others.filter((c) => usable.includes(c)).map((c) => CLI_LABEL[c]).join(' or ') + '.'}`
    checks.push(check)
    const path = tools[cli].path
    if (!path) continue
    const signIn = signIns[cli] ?? { state: 'unknown' }
    const signInCheck: DoctorCheck = { id: `${cli}-signin`, title: `${label} sign-in`, status: 'ok', message: '', required, actions: [cli === 'agy' ? keyAction() : signInAction(cli, path, context.codexHome)] }
    if (cli === 'agy') {
      // Never `agy login`: a personal Google login may not drive an orchestrator, so agents use a Gemini API key.
      if (signIn.state === 'signedIn') signInCheck.message = 'A Gemini API key is stored.'
      else Object.assign(signInCheck, { status: 'missing', message: 'No Gemini API key yet. Antigravity agents sign in with one, not with your Google login.' })
      checks.push(signInCheck)
      continue
    }
    if (signIn.state === 'signedIn') signInCheck.message = `Signed in${signIn.detail ? ` (${signIn.detail})` : ''}.`
    else if (signIn.state === 'signedOut') Object.assign(signInCheck, { status: 'missing', message: `Not signed in. Sign in opens ${label}'s sign-in in your browser.` })
    else Object.assign(signInCheck, { status: 'warning', message: `${signIn.detail ?? "Couldn't tell whether you're signed in"}. Chats may ask you to sign in.` })
    checks.push(signInCheck)
  }
  const ready = !!tools.tmux.path && !!tools.git.path && usable.length > 0
  return { checks, ready, usable, checkedAt: now }
}

/** The action named `action` of check `check`, for running it. */
export function findAction(report: DoctorReport, check: string, action: string): FixAction | undefined {
  return report.checks.find((c) => c.id === check)?.actions.find((a) => a.id === action)
}
