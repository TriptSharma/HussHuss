import { statSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { ClaudeCodeAdapter, locateClaude } from '../core/agent/claude/adapter'
import { FakeAgentAdapter } from '../core/agent/fake'
import { TmuxServer } from '../core/tmux/server'
import { Tmux, locateTmux } from '../core/tmux/tmux'
import { uiSocketPath } from '../core/paths'
import { Agentd } from './daemon'

// agentd: the background helper that owns the agents (DESIGN.md §3.1). Runs as a plain Node script on
// Electron's own Node (ELECTRON_RUN_AS_NODE=1). Usage: agentd [--tmux-config <path>] [--socket <path>]
// shortcut: started detached by the app, not yet registered as a LaunchAgent through SMAppService.

const { values } = parseArgs({ options: { 'tmux-config': { type: 'string' }, socket: { type: 'string' } } })
const tmuxConfig = values['tmux-config'] ?? join(__dirname, '../../config/tmux.conf')
const tmux = locateTmux() ? new TmuxServer(new Tmux(tmuxConfig)) : undefined
const runner = join(__dirname, 'runner.js')

const agentd = new Agentd(
  {
    'claude-code': tmux && locateClaude() ? new ClaudeCodeAdapter({ tmux, script: runner }) : undefined,
    fake: new FakeAgentAdapter(),
  },
  String(statSync(__filename).mtimeMs),
  () => void agentd.close().then(() => process.exit(0)),
  tmux,
)

agentd.listen(values.socket ?? uiSocketPath()).then(
  () => console.log(`agentd ${process.pid} listening`),
  (error: unknown) => {
    console.error(String(error))
    process.exit(1)
  },
)
// Agents live in tmux, so agentd exiting leaves them running; their runners lose the connection (T20 reconnects).
process.on('SIGTERM', () => void agentd.close().then(() => process.exit(0)))
