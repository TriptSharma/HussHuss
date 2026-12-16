import { spawn } from 'node:child_process'
import { TMUX_SOCKET } from '../identity'
import { locateTool, missingToolError, toolSearchPath } from '../tools/current'

/** tmux as tool discovery found it (src/core/tools): your path for it, the bundled one, or the one on your PATH. */
export function locateTmux(): string | undefined {
  return locateTool('tmux')
}

/** Who the user is, the PATH tool discovery built (the found tools' folders and your login shell's PATH) and a UTF-8 locale. Nothing else from the app's environment (DESIGN.md §4.2). */
export function cleanEnvironment(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const clean: Record<string, string> = {
    PATH: toolSearchPath(),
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
  return 'exec ' + argv.map((arg) => `'${arg.replaceAll("'", `'\\''`)}'`).join(' ')
}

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
    if (!executable) throw missingToolError('tmux')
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
