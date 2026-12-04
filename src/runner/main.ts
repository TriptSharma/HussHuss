import { spawn } from 'node:child_process'
import { connect } from 'node:net'
import { basename } from 'node:path'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import { ClaudeProtocol } from '../core/agent/claude/protocol'
import { type CodexStart, CodexProtocol } from '../core/agent/codex/protocol'
import type { AgentEvent } from '../core/agent/interface'
import type { CliProtocol, RunnerCommand, RunnerStarted } from '../core/agent/runner-link'
import { LineEditor } from './line-editor'
import { Screen, paneAnswer, render } from './pane'
import { Runner } from './runner'

// agent-runner: runs in an agent's tmux window, owns the CLI's stdio and connects it to the adapter
// (DESIGN.md §3.3). Usage: runner --socket <path> --protocol <kind> [--start <json>] -- <cli> [args...]

const { values, positionals } = parseArgs({
  options: { socket: { type: 'string' }, protocol: { type: 'string' }, start: { type: 'string' } },
  allowPositionals: true,
})
const [command, ...args] = positionals
if (!values.socket || !command) {
  process.stderr.write('usage: runner --socket <path> --protocol <kind> -- <cli> [args...]\n')
  process.exit(2)
}

function protocolFor(kind: string | undefined): CliProtocol {
  if (kind === 'claude-code') return new ClaudeProtocol(process.cwd())
  if (kind === 'codex' && values.start) return new CodexProtocol(process.cwd(), JSON.parse(values.start) as CodexStart)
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

// The CLI, without the variable that makes Electron run as Node.
const { ELECTRON_RUN_AS_NODE: _, ...environment } = process.env
const cli = spawn(command, args, { env: environment, stdio: ['pipe', 'pipe', 'pipe'] })
let stderr = ''
cli.stderr.on('data', (chunk: Buffer) => (stderr = (stderr + chunk.toString()).slice(-4000)))
cli.stdin.on('error', () => undefined) // the CLI exited; 'close' reports it

// shortcut: no buffering or reconnect if the adapter goes away; comes with agentd in T15/T20.
const socket = connect(values.socket)
socket.on('error', (error) => screen.write(`\x1b[31mlost the app connection: ${error.message}\x1b[0m`))

function emit(event: AgentEvent): void {
  if (!socket.destroyed) socket.write(JSON.stringify(event) + '\n')
  render(screen, event)
}

const runner = new Runner(protocol, (text) => cli.stdin.write(text), emit)

// A CLI that picks its own session id hands it over before any event, or says why it couldn't.
const report = (started: RunnerStarted) => socket.write(JSON.stringify(started) + '\n')
protocol.start?.((text) => cli.stdin.write(text)).then(
  (id) => report({ started: id }),
  (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    screen.write(`\x1b[31m${message}\x1b[0m`)
    report({ startFailed: message })
    cli.kill('SIGTERM')
  },
)

createInterface({ input: cli.stdout }).on('line', (line) => runner.cliLine(line))
createInterface({ input: socket }).on('line', (line) => {
  const message = JSON.parse(line) as RunnerCommand
  switch (message.type) {
    case 'send':
      return runner.send(message.message)
    case 'respond':
      return void runner.respond(message.id, message.answer)
    case 'interrupt':
      return void runner.interrupt()
    case 'stop':
      stopped = true
      runner.stop()
      cli.stdin.end() // Claude Code exits at the end of its input
      setTimeout(() => cli.kill('SIGTERM'), 5_000).unref()
  }
})

cli.on('error', (error) => {
  stderr += `\n${error.message}`
})
// The dead pane keeps this status (remain-on-exit): 0 only for a stop, so a crash shows after a restart.
let stopped = false
cli.on('close', (code) => {
  runner.exited(code, stderr)
  restoreTerminal()
  const status = stopped ? 0 : code || 1
  socket.end(() => process.exit(status))
  setTimeout(() => process.exit(status), 1_000).unref()
})

function onSubmit(text: string): void {
  const request = runner.firstRequest
  if (!request) return runner.send({ text, author: 'user' })
  const answer = paneAnswer(request.kind, text)
  if (answer) runner.respond(request.id, answer)
  else screen.write(`  \x1b[2manswer this one in the app\x1b[0m`)
}

function onInterrupt(): void {
  if (runner.isTurnRunning) {
    screen.write('  \x1b[33m^C interrupting…\x1b[0m')
    runner.interrupt()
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
    cli.kill('SIGTERM')
    restoreTerminal()
    process.exit(0)
  })
}

screen.write(`\x1b[2m─ ${basename(command)} · ${basename(process.cwd())} ─\x1b[0m`)
