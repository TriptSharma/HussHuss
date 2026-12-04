import { mkdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { ClaudeCodeAdapter, locateClaude } from '../core/agent/claude/adapter'
import { CodexAdapter, locateCodex } from '../core/agent/codex/adapter'
import { FakeAgentAdapter } from '../core/agent/fake'
import { TmuxServer } from '../core/tmux/server'
import { Tmux, locateTmux } from '../core/tmux/tmux'
import { uiSocketPath } from '../core/paths'
import { Agentd } from './daemon'
import { Store } from './store'

// agentd: the background helper that owns the agents (DESIGN.md §3.1). Runs as a plain Node script on
// Electron's own Node (ELECTRON_RUN_AS_NODE=1). Usage: agentd [--tmux-config <path>] [--socket <path>]
// shortcut: started detached by the app, not yet registered as a LaunchAgent through SMAppService.

const { values } = parseArgs({ options: { 'tmux-config': { type: 'string' }, socket: { type: 'string' } } })
const tmuxConfig = values['tmux-config'] ?? join(__dirname, '../../config/tmux.conf')
const tmux = locateTmux() ? new TmuxServer(new Tmux(tmuxConfig)) : undefined
const runner = join(__dirname, 'runner.js')
const socket = values.socket ?? uiSocketPath()
// The store sits beside the socket, so a test agentd with its own socket also has its own store.
mkdirSync(dirname(socket), { recursive: true, mode: 0o700 })
const store = Store.open(join(dirname(socket), 'husshuss.db'))
const control = join(dirname(socket), 'control.sock')
const mcp = { script: join(__dirname, 'mcp.js'), socket: control }
const quit = () => void agentd.close().then(() => (store.close(), process.exit(0)))

const agentd = new Agentd({
  adapters: {
    'claude-code': tmux && locateClaude() ? new ClaudeCodeAdapter({ tmux, script: runner, mcp }) : undefined,
    codex: tmux && locateCodex() ? new CodexAdapter({ tmux, script: runner, mcp }) : undefined,
    fake: new FakeAgentAdapter(),
  },
  stamp: String(statSync(__filename).mtimeMs),
  onQuit: quit,
  store,
  tmux,
})

agentd.listen(socket, control).then(
  () => console.log(`agentd ${process.pid} listening`),
  (error: unknown) => {
    console.error(String(error))
    process.exit(1)
  },
)
// Agents live in tmux, so agentd exiting leaves them running; their runners lose the connection (T20 reconnects).
process.on('SIGTERM', quit)
