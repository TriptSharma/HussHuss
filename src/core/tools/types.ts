// What tool discovery reports (I1). Shared by agentd and the UI protocol, so it holds types only.

/** The external programs HussHuss runs. */
export type ToolName = 'tmux' | 'claude' | 'codex' | 'agy' | 'git'

export const TOOL_NAMES: readonly ToolName[] = ['tmux', 'claude', 'codex', 'agy', 'git']

/**
 * Where a tool was found: the path you set in HussHuss, the tmux bundled with the app, your login
 * shell's PATH, or one of the folders tools are usually installed in (Homebrew, npm, nvm, the system's...).
 */
export type ToolSource = 'override' | 'bundled' | 'shell' | 'known'

export interface ToolStatus {
  tool: ToolName
  /** Its executable, or null when it wasn't found. */
  path: string | null
  source: ToolSource | null
  /** Its version, e.g. "3.5a", when `--version` answered quickly. */
  version?: string
  /** The path you set in HussHuss for it, if any, even when it isn't usable. */
  override?: string
  /** Why it's missing, or why your path for it wasn't used. Names the tool and where it looked. */
  error?: string
  /** The folders searched, in order, after the override and bundled paths. */
  searched: string[]
}

export interface ToolReport {
  tools: Record<ToolName, ToolStatus>
  /** The folders of your login shell's PATH, or null when the shell couldn't be read. */
  shellPath: string[] | null
  /** Why the login shell's PATH couldn't be read. */
  shellError?: string
  /** The PATH agents and tmux panes get: the found tools' folders, your login shell's PATH, then the system's. */
  agentPath: string
  /** When the scan finished, in ms since 1970. */
  scannedAt: number
}
