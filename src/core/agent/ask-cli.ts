import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { createInterface } from 'node:readline'
import { jsonLine } from '../json-line'
import { cleanEnvironment } from '../tmux/tmux'

/**
 * Starts a CLI in its JSON-lines mode with the agents' environment, writes `messages`, and resolves with what
 * `pick` returns for the first line it wants; an error it throws rejects. For questions that need no chat.
 */
export function askCli<T>(cli: string[], messages: unknown[], pick: (message: any) => T | undefined, env: Record<string, string> = {}, timeoutMs = 10_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = spawn(cli[0]!, cli.slice(1), { cwd: tmpdir(), env: { ...cleanEnvironment(), ...env }, stdio: ['pipe', 'pipe', 'ignore'] })
    const timer = setTimeout(() => finish(() => reject(new Error(`no answer in ${timeoutMs / 1000}s`))), timeoutMs)
    const finish = (settle: () => void) => (clearTimeout(timer), child.kill(), settle())
    child.on('error', (error) => finish(() => reject(error)))
    child.on('close', (code) => finish(() => reject(new Error(`exited with status ${code} before answering`)))) // no effect once settled
    child.stdin.on('error', () => undefined) // it exited; 'close' reports it
    createInterface({ input: child.stdout }).on('line', (line) => {
      try {
        const answer = pick(JSON.parse(line))
        if (answer !== undefined) finish(() => resolve(answer))
      } catch (error) {
        if (!(error instanceof SyntaxError)) finish(() => reject(error)) // a line that isn't JSON isn't the answer
      }
    })
    child.stdin.write(messages.map(jsonLine).join(''))
  })
}
