import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { basename } from 'node:path'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import { GEMINI_KEY_HOME_ENV, readGeminiKey } from '../core/agent/agy/key'
import { type AgyStart, AgyProtocol } from '../core/agent/agy/protocol'
import { ClaudeProtocol } from '../core/agent/claude/protocol'
import { type CodexStart, CodexProtocol } from '../core/agent/codex/protocol'
import type { AgentEvent } from '../core/agent/interface'
import type { CliProtocol, RunnerCommand, RunnerStarted } from '../core/agent/runner-link'
import { HubLink } from './hub-link'
import { LineEditor } from './line-editor'
import { Screen, paneAnswer, render } from './pane'
import { Runner } from './runner'

// agent-runner: runs in an agent's tmux window, owns the CLI's stdio and connects it to the adapter
// (DESIGN.md §3.3). Usage: runner --hub <path> --agent <id> --protocol <kind> [--start <json>] -- <cli> [args...]

const { values, positionals } = parseArgs({
  options: { hub: { type: 'string' }, agent: { type: 'string' }, protocol: { type: 'string' }, start: { type: 'string' } },
  allowPositionals: true,
})
const [command, ...args] = positionals
if (!values.hub || !values.agent || !command) {
  process.stderr.write('usage: runner --hub <path> --agent <id> --protocol <kind> -- <cli> [args...]\n')
  process.exit(2)
}

function protocolFor(kind: string | undefined): CliProtocol {
  if (kind === 'claude-code') return new ClaudeProtocol(process.cwd())
  if (kind === 'codex' && values.start) return new CodexProtocol(process.cwd(), JSON.parse(values.start) as CodexStart)
  if (kind === 'agy' && values.start) return new AgyProtocol(process.cwd(), JSON.parse(values.start) as AgyStart)
  process.stderr.write(`unknown protocol: ${kind}\n`)
  process.exit(2)
}
const protocol = protocolFor(values.protocol)

// The pane: raw keyboard (no 1024-byte line limit, Ctrl-C as a byte) and bracketed paste.
const tty = process.stdin.isTTY
function restoreTerminal(): void {
  if (!tty) return
  process.stdin.setRawMode(false)
  process.stdout.write('\x1b[?2004l\r\n')
}
if (tty) {
  process.stdin.setRawMode(true) // libuv's raw mode keeps output processing, so \n still returns the cursor
  process.stdout.write('\x1b[?2004h')
}

const editor = new LineEditor(onSubmit, onInterrupt)
const screen = new Screen(process.stdout, () => editor.display)

const dim = (text: string) => `  \x1b[2m${text}\x1b[0m`
const link = new HubLink(values.hub, values.agent, onCommand, (notice) => screen.write(dim(notice)))
let cli: ChildProcessWithoutNullStreams | undefined
let runner: Runner | undefined
let stderr = ''
// The dead pane keeps this status (remain-on-exit): 0 only for a stop, so a crash shows after a restart.
let stopped = false

function emit(event: AgentEvent): void {
  link.send(event)
  render(screen, event)
}

function onCommand(message: RunnerCommand): void {
  if (!runner || !cli) return
  switch (message.type) {
    case 'send':
      return runner.send(message.message)
    case 'respond':
      return void runner.respond(message.id, message.answer)
    case 'interrupt':
      return void runner.interrupt()
    case 'configure':
      return runner.configure(message.model, message.effort)
    case 'stop': {
      stopped = true
      runner.stop()
      cli.stdin.end() // Claude Code exits at the end of its input
      const running = cli
      setTimeout(() => running.kill('SIGTERM'), 5_000).unref()
    }
  }
}

/** Starts the CLI once agentd has handed over the agent's token, which the CLI passes to the app's MCP shim. */
function startCli(token: string | undefined): void {
  // Without the variable that makes Electron run as Node.
  const { ELECTRON_RUN_AS_NODE: _, [GEMINI_KEY_HOME_ENV]: keyHome, ...environment } = process.env
  // agy's Gemini API key, read here: in the window's environment it would be on tmux's command line.
  const key = keyHome ? readGeminiKey(keyHome) : undefined
  const child = spawn(command!, args, { env: { ...environment, ...(token ? { AGENT_TOKEN: token } : {}), ...(key ? { GEMINI_API_KEY: key } : {}) }, stdio: ['pipe', 'pipe', 'pipe'] })
  cli = child
  child.stderr.on('data', (chunk: Buffer) => (stderr = (stderr + chunk.toString()).slice(-4000)))
  child.stdin.on('error', () => undefined) // the CLI exited; 'close' reports it
  const running = new Runner(protocol, (text) => child.stdin.write(text), emit)
  runner = running

  // A CLI that picks its own session id hands it over before any event, or says why it couldn't.
  const report = (started: RunnerStarted) => link.send(started)
  protocol.start?.((text) => child.stdin.write(text)).then(
    (id) => report({ started: id }),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      screen.write(`\x1b[31m${message}\x1b[0m`)
      report({ startFailed: message })
      child.kill('SIGTERM')
    },
  )

  createInterface({ input: child.stdout }).on('line', (line) => running.cliLine(line))
  child.on('error', (error) => {
    stderr += `\n${error.message}`
  })
  child.on('close', (code) => {
    running.exited(code, stderr)
    restoreTerminal()
    const status = stopped ? 0 : code || 1
    void link.end().then(() => process.exit(status))
    setTimeout(() => process.exit(status), 1_000).unref()
  })
}

link.open().then(({ token, history = [] }) => {
  for (const event of history) render(screen, event) // a resumed session's past, as it looked before
  startCli(token)
}, (error: unknown) => {
  screen.write(`\x1b[31mcould not reach the app: ${error instanceof Error ? error.message : String(error)}\x1b[0m`)
  restoreTerminal()
  process.exit(1)
})

function onSubmit(text: string): void {
  if (!runner) return
  const request = runner.firstRequest
  if (!request) return runner.send({ text, author: 'user' })
  const answer = paneAnswer(request.kind, text)
  if (answer) runner.respond(request.id, answer)
  else screen.write(`  \x1b[2manswer this one in the app\x1b[0m`)
}

function onInterrupt(): void {
  if (runner?.isTurnRunning) {
    screen.write('  \x1b[33m^C interrupting…\x1b[0m')
    runner?.interrupt()
  } else {
    editor.clear()
    screen.redraw()
  }
}

process.stdin.on('data', (data: Buffer) => {
  editor.feed(data)
  screen.redraw()
})

for (const signal of ['SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => {
    cli?.kill('SIGTERM')
    restoreTerminal()
    process.exit(0)
  })
}

screen.write(`\x1b[2m─ ${basename(command)} · ${basename(process.cwd())} ─\x1b[0m`)
