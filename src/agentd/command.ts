import { execFile, spawn } from 'node:child_process'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { waitPattern } from '../core/command-policy'
import { type CommandPlan, sandboxCommand } from './command-safety'
import { git } from './worktrees'

export function commandOptions(command: string, args: Record<string, unknown>) {
  const seconds = args.timeout_seconds ?? 1800
  if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 1 || seconds > 1800)
    throw new Error('timeout_seconds must be an integer from 1 to 1800')
  const wait = waitPattern(command)
  const reason = typeof args.wait_reason === 'string' ? args.wait_reason.trim() : ''
  if (wait && !reason)
    throw new Error(`Detected ${wait}. Run the process in the foreground with timeout_seconds, batch related tests, or explain the required delay in wait_reason.`)
  return { seconds, wait, reason }
}

export class QuotaError extends Error {}

// A 429 alone can be transient. Require a terminal quota diagnostic, not a mention of rate limits.
function exhausted(text: string): boolean {
  if (/["'](?:code|type)["']\s*:\s*["'](?:insufficient_quota|billing_hard_limit_reached)["']/i.test(text)) return true
  return /(?:\b429\b|resource_exhausted|quota exceeded for metric:)/i.test(text)
    && /(?:insufficient_quota|billing_hard_limit_reached|requestsperday|tokensperday|daily (?:request |token )?(?:limit|quota) (?:reached|exceeded|exhausted)|quota exceeded for metric:[^\n]*limit: 0\b)/i.test(text)
}

/**
 * What git needs from outside the sandbox: who commits, and an index that is up to date. Right after a checkout
 * git re-reads files to tell whether they changed, which fails on the ones hidden here, such as a tracked .npmrc.
 */
async function gitSetup(plan: CommandPlan, cwd: string): Promise<Record<string, string>> {
  if (plan.argv.some((arg) => /\bgit\b/.test(arg))) await git(cwd, ['status', '--porcelain', '--untracked-files=no']).catch(() => undefined)
  const user = await git(cwd, ['config', '--get-regexp', '^user\\.(name|email)$']).catch(() => '') // none set, or no git
  return Object.fromEntries(user.split('\n').filter(Boolean).map((line) => [line.slice(0, line.indexOf(' ')), line.slice(line.indexOf(' ') + 1)]))
}

/** One foreground process group. Only the final, bounded result goes back through MCP. `folder` keeps the command's temporary files; without it they go when it ends. */
export async function runCommand(plan: CommandPlan, cwd: string, signal: AbortSignal, preview: (tail: string) => void, seconds = 1800, repo?: string, folder?: string): Promise<string> {
  const temp = folder ?? await mkdtemp(join(await realpath(tmpdir()), 'hh-command-'))
  try {
    const spec = sandboxCommand(plan, cwd, temp, repo, await gitSetup(plan, cwd))
    return await execute(spec, signal, preview, seconds)
  } finally {
    if (!folder) await rm(temp, { recursive: true, force: true })
  }
}

/**
 * Stops what an agent's commands left running, such as a test's tmux server, which leaves its command's process group.
 * Whatever a command starts has the agent's temp folder as its home. `busy`: another command of the agent is running.
 */
export async function stopLeftovers(home: string, busy: () => boolean): Promise<void> {
  const { stdout } = await promisify(execFile)('/bin/ps', ['-axwwE', '-o', 'pid=,command='], { maxBuffer: 64 * 1024 * 1024 })
  if (busy()) return // it may own some of them; its own end comes back here
  for (const line of stdout.split('\n')) {
    if (!`${line} `.includes(` HOME=${home} `)) continue
    try { process.kill(Number.parseInt(line, 10), 'SIGKILL') } catch { /* already exited */ }
  }
}

function execute({ argv, env, cwd }: ReturnType<typeof sandboxCommand>, signal: AbortSignal, preview: (tail: string) => void, seconds: number): Promise<string> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const child = spawn(argv[0]!, argv.slice(1), { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    let trimmed = false
    let pending: NodeJS.Timeout | undefined
    // Only watchers see this status. Keep the command buffer and MCP result untouched.
    const started = performance.now()
    const heartbeat = setTimeout(() => {
      const elapsed = Math.round((performance.now() - started) / 1000)
      heartbeat.refresh()
      preview(`Still running · ${elapsed}s elapsed${output ? '\n' + output : ''}`)
    }, 10_000)
    const collect = (chunk: string) => {
      heartbeat.refresh()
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
    let failure: Error | undefined
    const stop = () => {
      if (!child.pid) return
      try { process.kill(-child.pid, 'SIGKILL') } catch { /* already exited */ }
    }
    const deadline = setTimeout(() => {
      if (failure) return
      failure = new Error(`Command exceeded its ${seconds}s execution deadline`)
      stop()
    }, seconds * 1000)
    let diagnostic = ''
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      collect(chunk)
      const errorText = diagnostic + chunk
      diagnostic = errorText.slice(-4096)
      if (!failure && exhausted(errorText)) {
        failure = new QuotaError('Provider quota exhausted. Stop retries and report the limit or use an available model.')
        stop()
      }
    })
    signal.addEventListener('abort', stop, { once: true })
    // The route is foreground-only. Do not leave a background job in this group
    // holding the approval (or the output pipes) after its shell exits.
    child.once('exit', stop)
    child.once('error', reject)
    child.once('close', (code, killed) => {
      signal.removeEventListener('abort', stop)
      clearTimeout(heartbeat)
      clearTimeout(deadline)
      clearTimeout(pending)
      if (failure) {
        failure.message += '\n' + output
        return reject(failure)
      }
      if (code !== 0 && exhausted(output)) return reject(new QuotaError('Provider quota exhausted. Do not retry.\n' + output))
      const result = [signal.aborted ? 'Command cancelled or timed out' : killed ? 'Signal ' + killed : 'Exit ' + code,
        trimmed ? '[earlier output omitted]' : '', output].filter(Boolean).join('\n')
      if (signal.aborted || code !== 0) reject(new Error(result))
      else resolve(result)
    })
  })
}
