import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { build } from 'vite'
import { ClaudeCodeAdapter, locateClaude } from '../core/agent/claude/adapter'
import { tmpdir } from 'node:os'
import { type RunnerOptions, RunnerHub } from '../core/agent/runner-link'
import { TmuxServer } from '../core/tmux/server'
import { Tmux, locateTmux } from '../core/tmux/tmux'
import type { AgentAdapter } from '../core/agent/interface'
import type { ContractSubject } from '../core/agent/contract.test'
import { tempDir } from './helpers'

const root = resolve(__dirname, '../..')

/** Real Claude Code (haiku) in tmux: costs money and minutes, so only with HUSSHUSS_REAL_AGENTS=1. */
export const claudeAvailable = process.env.HUSSHUSS_REAL_AGENTS === '1' && !!locateClaude() && !!locateTmux()

type Prompts = Omit<ContractSubject, 'name' | 'makeAdapter' | 'setup' | 'teardown'>

/** A real CLI in tmux, with its own build of the runner and its own tmux server. */
export function realSubject(name: string, makeAdapter: (runner: RunnerOptions) => AgentAdapter, prompts: Prompts): ContractSubject {
  let server: TmuxServer | undefined
  let hub: RunnerHub | undefined
  let script = ''
  let removeBuild = async () => undefined as unknown
  return {
    name,
    async setup() {
      // Its own build of the runner, so `npm run build` elsewhere can't swap it mid-test.
      const dir = await tempDir('runner build')
      removeBuild = dir.remove
      await build({
        configFile: false,
        logLevel: 'warn',
        build: {
          ssr: join(root, 'src/runner/main.ts'),
          outDir: dir.path,
          rollupOptions: { output: { format: 'cjs', entryFileNames: 'runner.cjs' } },
        },
      })
      script = join(dir.path, 'runner.cjs')
      server = new TmuxServer(new Tmux(join(root, 'config/tmux.conf'), `husshuss-test-${randomUUID().slice(0, 8)}`))
      hub = new RunnerHub(join(tmpdir(), `husshuss-${randomUUID().slice(0, 8)}.sock`)) // short: socket paths max out at 104 bytes
      await hub.listen()
    },
    async teardown() {
      await hub?.close()
      await server?.kill()
      await removeBuild()
    },
    makeAdapter: () => makeAdapter({ tmux: server!, script, hub: hub! }),
    ...prompts,
  }
}

export function claudeSubject(): ContractSubject {
  return realSubject('Claude Code', (runner) => new ClaudeCodeAdapter({ ...runner, defaultModel: 'haiku' }), {
    turnTimeoutMs: 120_000,
    reply: (word) => `Reply with exactly the word ${word} and nothing else.`,
    writeNote: 'Use the Write tool to create note.txt in the current folder containing exactly: hi. Then reply DONE.',
    needsPermission: 'Use the Bash tool to run exactly this command: date > perm.txt. If it is refused, reply REFUSED and do nothing else.',
    asksQuestion:
      'Use the AskUserQuestion tool to ask me one question: which colour I prefer, with exactly two options, red and blue. Then reply with just the colour I picked.',
    proposesPlan:
      'Use the EnterPlanMode tool. Then, without looking at any files, present this one-step plan with the ExitPlanMode tool: "Create plan.txt containing hi." ' +
      'If I ask for changes, revise the plan and present it again with ExitPlanMode. Once I approve it, reply APPROVED and do nothing else.',
    slowReply: 'Write the numbers from 1 to 300, one per line, each followed by a short word.',
    remember: (word) => `Remember the codeword ${word}. Reply with just OK.`,
    recall: 'List every codeword I have given you, comma-separated, and nothing else.',
  })
}
