import { mkdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { ClaudeCodeAdapter, locateClaude } from '../core/agent/claude/adapter'
import { CodexAdapter, locateCodex } from '../core/agent/codex/adapter'
import { FakeAgentAdapter } from '../core/agent/fake'
import { RunnerHub } from '../core/agent/runner-link'
import { TmuxServer } from '../core/tmux/server'
import { Tmux, locateTmux } from '../core/tmux/tmux'
import { uiSocketPath } from '../core/paths'
import { Agentd } from './daemon'
import { Store } from './store'
import { WorktreeManager } from './worktrees'

// agentd: the background helper that owns the agents (DESIGN.md §3.1). Runs as a plain Node script on
// Electron's own Node (ELECTRON_RUN_AS_NODE=1). Usage: agentd [--tmux-config <path>] [--tmux <path>] [--socket <path>]
// --tmux: the packaged app's own tmux (I3); without it, the system's.
// shortcut: started detached by the app, not yet registered as a LaunchAgent through SMAppService.

const { values } = parseArgs({ options: { 'tmux-config': { type: 'string' }, tmux: { type: 'string' }, socket: { type: 'string' } } })
const tmuxConfig = values['tmux-config'] ?? join(__dirname, '../../config/tmux.conf')
const tmuxExecutable = values.tmux ?? locateTmux()
const tmux = tmuxExecutable ? new TmuxServer(new Tmux(tmuxConfig, undefined, tmuxExecutable)) : undefined
const runner = join(__dirname, 'runner.js')
const socket = values.socket ?? uiSocketPath()
// The store sits beside the socket, so a test agentd with its own socket also has its own store.
mkdirSync(dirname(socket), { recursive: true, mode: 0o700 })
const store = Store.open(join(dirname(socket), 'husshuss.db'))
const control = join(dirname(socket), 'control.sock')
const mcp = { script: join(__dirname, 'mcp.js'), socket: control }
// Codex agents' own CODEX_HOME (T46); Codex refuses one that doesn't exist, `codex login` included.
const codexHome = join(dirname(socket), 'codex')
mkdirSync(codexHome, { recursive: true, mode: 0o700 })
const hub = new RunnerHub(join(dirname(socket), 'runner.sock'))
// The agents keep running in tmux: the next agentd reattaches them. Not hub.close(): it would wait for
// the runners' connections, which only this process exiting drops.
const quit = () => void agentd.close().then(() => (store.close(), process.exit(0)))

const agentd = new Agentd({
  adapters: {
    'claude-code': tmux && locateClaude() ? new ClaudeCodeAdapter({ tmux, script: runner, hub, mcp }) : undefined,
    codex: tmux && locateCodex() ? new CodexAdapter({ tmux, script: runner, hub, mcp, home: codexHome }) : undefined,
    fake: new FakeAgentAdapter(),
  },
  stamp: String(statSync(__filename).mtimeMs),
  onQuit: quit,
  store,
  tmux,
  hub,
  worktrees: new WorktreeManager(join(dirname(socket), 'worktrees')),
})

agentd
  .listen(socket) // refuses when another agentd answers, so the runner socket is free after it
  .then(() => hub.listen())
  .then(() => agentd.reattach())
  .then(() => agentd.listenControl(control))
  .then(
    () => console.log(`agentd ${process.pid} listening`),
    (error: unknown) => {
      console.error(String(error))
      process.exit(1)
    },
  )
// Agents live in tmux, so agentd exiting leaves them running; their runners reconnect to the next agentd.
process.on('SIGTERM', quit)
