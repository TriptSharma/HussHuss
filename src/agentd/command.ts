import { spawn } from 'node:child_process'
import { cleanEnvironment } from '../core/tmux/tmux'

export interface CommandSpec {
  argv: string[]
  env?: Record<string, string>
}

/** One foreground process group. Only the final, bounded result goes back through MCP. */
export function runCommand({ argv, env }: CommandSpec, cwd: string, signal: AbortSignal, preview: (tail: string) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const child = spawn(argv[0]!, argv.slice(1), { cwd, env: { ...cleanEnvironment(), ...env }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    let trimmed = false
    let pending: NodeJS.Timeout | undefined
    const collect = (chunk: string) => {
      output += chunk
      if (output.length > 8000) {
        trimmed = true
        output = output.slice(-8000)
      }
      pending ??= setTimeout(() => {
        pending = undefined
        preview(output)
      }, 200)
    }
    child.stdout.setEncoding('utf8').on('data', collect)
    child.stderr.setEncoding('utf8').on('data', collect)
    const stop = () => {
      if (!child.pid) return
      try { process.kill(-child.pid, 'SIGKILL') } catch { /* already exited */ }
    }
    signal.addEventListener('abort', stop, { once: true })
    child.once('error', reject)
    child.once('close', (code, killed) => {
      signal.removeEventListener('abort', stop)
      clearTimeout(pending)
      const result = [signal.aborted ? 'Command cancelled or timed out' : killed ? 'Signal ' + killed : 'Exit ' + code,
        trimmed ? '[earlier output omitted]' : '', output].filter(Boolean).join('\n')
      if (signal.aborted || code !== 0) reject(new Error(result))
      else resolve(result)
    })
  })
}
