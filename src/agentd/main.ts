import { mkdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { AgyAdapter } from '../core/agent/agy/adapter'
import { ClaudeCodeAdapter } from '../core/agent/claude/adapter'
import { CodexAdapter } from '../core/agent/codex/adapter'
import { RunnerHub } from '../core/agent/runner-link'
import { bundleGuard } from '../core/agentd-handover'
import { TmuxServer } from '../core/tmux/server'
import { Tmux } from '../core/tmux/tmux'
import { type ToolReport, nodeHost } from '../core/tools'
import { buildStamp, uiSocketPath } from '../core/paths'
import { Agentd } from './daemon'
import { AgentdDoctor } from './doctor'
import { Store } from './store'
import { TempDisk } from './temp-disk'
import { AgentdTools } from './tools'
import { WorktreeManager } from './worktrees'

// agentd: the background helper that owns the agents (DESIGN.md §3.1). Runs as a plain Node script on
// Electron's own Node (ELECTRON_RUN_AS_NODE=1). Usage: agentd [--tmux-config <path>] [--socket <path>] [--bundled-tmux <path>]
// shortcut: started detached by the app, not yet registered as a LaunchAgent through SMAppService.

const { values } = parseArgs({ options: { 'tmux-config': { type: 'string' }, socket: { type: 'string' }, 'bundled-tmux': { type: 'string' } } })
const tmuxConfig = values['tmux-config'] ?? join(__dirname, '../../config/tmux.conf')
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
// The app's own agy folder (G4): the Gemini API key its agents use, apart from the user's own agy login, and (G3) its
// --gemini-dir, with the settings, custom agents and conversations.
const agyHome = join(dirname(socket), 'agy')
mkdirSync(agyHome, { recursive: true, mode: 0o700 })
const hub = new RunnerHub(join(dirname(socket), 'runner.sock'))
// Once an update has replaced the app under this agentd, its runners would start from the new build: refuse
// until the new app replaces this agentd (I5). Not under `npm run dev`, where the executable is node_modules' Electron.
const refuseStart = process.execPath.includes('/node_modules/') ? undefined : bundleGuard(process.execPath)
// The agents keep running in tmux: the next agentd reattaches them. Not hub.close(): it would wait for
// the runners' connections, which only this process exiting drops.
const quit = () => void agentd?.close().then(() => (store.close(), process.exit(0)))

// tmux and the CLIs where tool discovery finds them (src/core/tools, I1): your paths for them, your login shell's PATH, the usual install folders.
let tmux: TmuxServer | undefined
let agentd: Agentd | undefined
const adaptersFor = (report: ToolReport) => {
  // A tmux found later is used once; replacing one in use waits for a restart (Agentd.useTools).
  const tmuxPath = report.tools.tmux.path
  if (!tmux && tmuxPath) tmux = new TmuxServer(new Tmux(tmuxConfig, undefined, tmuxPath))
  const { claude, codex, agy } = report.tools
  return {
    'claude-code': tmux && claude.path ? new ClaudeCodeAdapter({ tmux, script: runner, hub, mcp, claude: claude.path, refuseStart }) : undefined,
    codex: tmux && codex.path ? new CodexAdapter({ tmux, script: runner, hub, mcp, codex: codex.path, home: codexHome, refuseStart }) : undefined,
    agy: tmux && agy.path ? new AgyAdapter({ tmux, script: runner, hub, mcp, agy: agy.path, home: agyHome, refuseStart }) : undefined,
  }
}
const host = nodeHost()
const tools = new AgentdTools(store, host, (report) => agentd?.useTools(adaptersFor(report), tmux), { bundledTmux: values['bundled-tmux'] })

tools
  .start()
  .then((report) => {
    for (const status of Object.values(report.tools)) console.log(status.path ? `${status.tool}: ${status.path} (${status.source}${status.version ? `, ${status.version}` : ''})` : `${status.tool}: ${status.error}`)
    if (report.shellError) console.log(report.shellError)
    agentd = new Agentd({
      adapters: adaptersFor(report),
      stamp: buildStamp(__filename),
      onQuit: quit,
      store,
      tmux,
      hub,
      worktrees: new WorktreeManager(join(dirname(socket), 'worktrees')),
      tools,
      doctor: new AgentdDoctor(tools, host, undefined, codexHome, agyHome),
      temp: new TempDisk(`/private/tmp/${basename(dirname(socket))}-${process.getuid!()}`, join(dirname(socket), 'temp.sparseimage')),
    })
    return agentd.listen(socket)
  }) // refuses when another agentd answers, so the runner socket is free after it
  .then(() => hub.listen())
  .then(() => agentd!.reattach())
  .then(() => agentd!.listenControl(control))
  .then(
    () => console.log(`agentd ${process.pid} listening`),
    (error: unknown) => {
      console.error(String(error))
      process.exit(1)
    },
  )
// Agents live in tmux, so agentd exiting leaves them running; their runners reconnect to the next agentd.
process.on('SIGTERM', quit)
