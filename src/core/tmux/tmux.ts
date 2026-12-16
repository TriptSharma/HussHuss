import { spawn } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { join } from 'node:path'
import { TMUX_SOCKET } from '../identity'

/** Fixed search path: an app started from Finder has no Homebrew directories in its PATH. */
export const SEARCH_PATH = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']

export function locateTmux(): string | undefined {
  for (const dir of SEARCH_PATH) {
    const path = join(dir, 'tmux')
    try {
      accessSync(path, constants.X_OK)
      return path
    } catch {
      // not in this directory
    }
  }
  return undefined
}

/**
 * The tmux built into the packaged app (I3, scripts/build-tmux.sh), `<resources>/bin/tmux`, preferred
 * over the system's: then the server and every client (the copied attach command too) are one version.
 * The window process finds it from `process.resourcesPath` and passes it to agentd as `--tmux`.
 * Undefined when the app has none, as under `npm run dev`, which uses the system's tmux.
 */
export function bundledTmux(resources: string): string | undefined {
  const path = join(resources, 'bin', 'tmux')
  try {
    accessSync(path, constants.X_OK)
    return path
  } catch {
    return undefined
  }
}

/** Who the user is, a fixed PATH and a UTF-8 locale. Nothing else from the app's environment (DESIGN.md §4.2). */
export function cleanEnvironment(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const clean: Record<string, string> = {
    PATH: SEARCH_PATH.join(':'),
    LANG: 'en_US.UTF-8',
    SHELL: '/bin/zsh',
    TERM: 'xterm-256color',
  }
  for (const key of ['HOME', 'USER', 'LOGNAME']) {
    const value = env[key]
    if (value) clean[key] = value
  }
  return clean
}

/**
 * One shell command line that runs `argv` exactly: every argument single-quoted, so paths with
 * spaces ("Application Support") survive, and `exec` so the pane's process is the command itself.
 */
export function shellCommand(argv: string[]): string {
  return 'exec ' + argv.map(shellQuote).join(' ')
}

/** One argument for a shell command line, single-quoted. */
export const shellQuote = (arg: string): string => `'${arg.replaceAll("'", `'\\''`)}'`

export class TmuxError extends Error {
  constructor(
    readonly args: string[],
    readonly status: number | null,
    readonly stderr: string,
  ) {
    super(`tmux ${args[0]} failed (${status}): ${stderr}`)
    this.name = 'TmuxError'
  }
}

/**
 * Runs tmux commands against the app's own server, `tmux -L <socket> -f <config>`. Every call uses a
 * clean environment, so the server, and every agent it starts, inherits nothing from the app.
 */
export class Tmux {
  readonly executable: string

  constructor(
    readonly config: string,
    readonly socket: string = TMUX_SOCKET,
    executable: string | undefined = locateTmux(),
  ) {
    if (!executable) throw new Error('tmux is not installed')
    this.executable = executable
  }

  /** `-f` only matters when a call starts the server; tmux ignores it otherwise. */
  get baseArgs(): string[] {
    return ['-L', this.socket, '-f', this.config]
  }

  /** Runs one tmux command and resolves with its stdout; rejects with tmux's stderr. */
  run(args: string[], input?: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.executable, [...this.baseArgs, ...args], {
        env: cleanEnvironment(),
        stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      })
      const out: Buffer[] = []
      const err: Buffer[] = []
      child.stdout!.on('data', (chunk: Buffer) => out.push(chunk))
      child.stderr!.on('data', (chunk: Buffer) => err.push(chunk))
      child.on('error', reject)
      child.on('close', (status) => {
        if (status === 0) resolve(Buffer.concat(out).toString())
        else reject(new TmuxError(args, status, Buffer.concat(err).toString().trim()))
      })
      if (input !== undefined) child.stdin?.end(input)
    })
  }
}
