import { spawn } from 'node:child_process'
import { mkdirSync, openSync } from 'node:fs'
import { basename, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { BrowserWindow, Menu, Notification, app, dialog, ipcMain } from 'electron'
import type { AgentKind, Answer } from '../core/agent/interface'
import { UiClient, UiError } from '../core/ui-client'
import { buildStamp, supportDir, uiSocketPath } from '../core/paths'
import { bundledTool } from '../core/tools/bundled'
import { RUNNER_PROTOCOL } from '../core/agent/runner-link'
import { handover } from '../core/agentd-handover'
import type { AgentInfo, AgentdHello, CliModels, CliUpdate, DoctorCheck, DoctorReport, ToolName, UiCall } from '../core/ui-protocol'
import type { OpenTarget } from '../preload/api'
import { notifier } from './notifier'

// The window process is only a client of agentd (DESIGN.md §3.1): it starts agentd when none answers,
// and relays between agentd's UI socket and the renderer.

const agentdScript = join(__dirname, 'agentd.js')
const tmuxConfig = app.isPackaged ? join(process.resourcesPath, 'tmux.conf') : join(app.getAppPath(), 'config/tmux.conf')
/** The tmux inside the packaged app (I3); `npm run dev` has none and agentd uses the system's. */
const tmuxExecutable = app.isPackaged ? bundledTool('tmux', process.resourcesPath) : undefined

let client: UiClient | undefined
let connecting: Promise<UiClient> | undefined
let agents: AgentInfo[] = []
/** Agents the renderer watches; watched again after agentd restarts. */
const watched = new Set<string>()
/** Open raw terminals and their sizes; reopened after agentd restarts. */
const terminals = new Map<string, { cols: number; rows: number }>()

/**
 * Set while an agentd from another build, whose runners we can't talk to, still runs agents (I5): we use it
 * until they've stopped, then replace it. The number is its agents still running.
 */
let waiting: number | undefined
let onWaiting: (running: number | undefined) => void = () => undefined
const running = (list: AgentInfo[]) => list.filter((a) => a.status !== 'done' && a.status !== 'failed').length

const broadcast = (channel: string, ...args: unknown[]) => {
  for (const window of BrowserWindow.getAllWindows()) window.webContents.send(channel, ...args)
}

/** The window, opened if you closed it; set by `serveAgents`. */
let showWindow: () => BrowserWindow = () => BrowserWindow.getAllWindows()[0]!
/** A notification's target that a window still loading hasn't taken yet. */
let opening: OpenTarget | undefined

const notify = notifier({
  show(alert, on) {
    const shown = new Notification({
      title: alert.title,
      subtitle: alert.subtitle,
      body: alert.body,
      actions: alert.actions.map((text) => ({ type: 'button', text })),
      hasReply: alert.reply !== undefined,
      replyPlaceholder: alert.reply,
    })
    shown.on('action', (event) => on.action(event.actionIndex))
    shown.on('reply', (event) => on.reply(event.reply))
    shown.on('click', () => on.click())
    shown.show()
    return shown
  },
  respond: (agent, request, answer) => call({ type: 'respond', agent, request, answer }),
  approve: (merge, report) => call({ type: 'review', merge, report, approve: true, feedback: '', rejected: [] }),
  open(target) {
    const window = showWindow()
    window.show()
    app.focus({ steal: true })
    if (window.webContents.isLoading()) opening = target
    else window.webContents.send('app:open', target)
  },
  watching: () => BrowserWindow.getFocusedWindow() !== null,
})

const handlers = {
  agents(list: AgentInfo[]) {
    agents = list
    broadcast('agents:list', list)
    if (Notification.isSupported()) notify(list)
    if (waiting === undefined || !client) return
    const left = running(list)
    if (left === 0) {
      // The old agentd's last agent stopped: closing makes `closed` connect again, which now replaces it.
      waiting = undefined
      onWaiting(undefined)
      client.close()
    } else if (left !== waiting) onWaiting((waiting = left))
  },
  backlog: (agent: string, entries: unknown) => broadcast('agent:backlog', agent, entries),
  commandOutput: (agent: string, id: string, output: string) => broadcast('agent:commandOutput', agent, { id, output }),
  entry: (agent: string, entry: unknown) => broadcast('agent:entry', agent, entry),
  terminal: (agent: string, data: string) => broadcast('terminal:data', agent, Buffer.from(data, 'base64')),
  closed() {
    client = undefined
    void agentd().catch((error: unknown) => console.error('agentd:', error))
  },
}

function agentd(): Promise<UiClient> {
  if (client) return Promise.resolve(client)
  connecting ??= connect().finally(() => (connecting = undefined))
  return connecting
}

async function connect(): Promise<UiClient> {
  const stamp = buildStamp(agentdScript)
  const found = await UiClient.connect(uiSocketPath(), handlers).catch(() => undefined)
  if (found) {
    const theirs = (await found.call({ type: 'hello' })) as AgentdHello
    const decision = handover({ stamp, runnerProtocol: RUNNER_PROTOCOL }, theirs, running(agents))
    if (decision.action === 'adopt') return adopt(found)
    if (decision.action === 'wait') {
      // Its runners speak another protocol: replacing it now would cut its agents off. It refuses new agents
      // meanwhile, as its app was replaced (bundleGuard in agentd).
      console.warn(`Using an agentd from another build until its ${decision.running} running agent(s) stop.`)
      onWaiting((waiting = decision.running))
      return adopt(found)
    }
    // An agentd from another build that speaks our runner protocol: replace it. Its agents keep running and
    // the new one reattaches them; one from before T20 refuses while it runs agents, so it stays.
    const quit = await found.call({ type: 'quit' }).then(() => true, () => false)
    if (quit) found.close()
    else {
      console.warn('Using an agentd from another build: it still runs agents.')
      return adopt(found)
    }
    for (let i = 0; i < 50 && (await answers(uiSocketPath())); i++) await sleep(100)
  }
  mkdirSync(supportDir(), { recursive: true })
  const log = openSync(join(supportDir(), 'agentd.log'), 'a')
  spawn(process.execPath, [agentdScript, '--tmux-config', tmuxConfig, ...(tmuxExecutable ? ['--bundled-tmux', tmuxExecutable] : [])], {
    detached: true, // outlives the app, and with it the agents
    stdio: ['ignore', log, log],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  }).unref()
  // agentd looks for its tools before it listens (I1): your login shell may take up to 5s, twice, to print its PATH.
  for (let attempt = 0; attempt < 200; attempt++) {
    await sleep(100)
    const started = await UiClient.connect(uiSocketPath(), handlers).catch(() => undefined)
    if (started) return adopt(started)
  }
  throw new Error(`agentd did not start; see ${join(supportDir(), 'agentd.log')}`)
}

const answers = (path: string) =>
  UiClient.connect(path, { agents() {}, backlog() {}, entry() {}, closed() {} }).then(
    (probe) => (probe.close(), true),
    () => false,
  )

async function adopt(connected: UiClient): Promise<UiClient> {
  client = connected
  for (const agent of watched) await connected.call({ type: 'watch', agent }).catch(() => watched.delete(agent))
  for (const [agent, size] of terminals) await connected.call({ type: 'openTerminal', agent, ...size }).catch(() => terminals.delete(agent))
  return connected
}

const call = async (body: UiCall) => (await agentd()).call(body)

/** The agent CLIs with a newer version (I5), from agentd; `check` looks them up online first. */
export const cliUpdates = async (check: boolean): Promise<CliUpdate[]> => ((await call({ type: 'cliUpdates', check })) as CliUpdate[] | undefined) ?? []

const rescanned: (() => void)[] = []
/** `listener` hears each Check again of the setup screen: the tools were looked for again, so the CLIs' versions may have changed. */
export function onToolsRescanned(listener: () => void): void {
  rescanned.push(listener)
}

/** Tells `listener` when an older agentd must finish its agents before this build's takes over (I5), and when it has. */
export function onAgentdWaiting(listener: (running: number | undefined) => void): void {
  onWaiting = listener
  listener(waiting)
}

export function serveAgents(window: () => BrowserWindow): void {
  showWindow = window
  void agentd().catch((error: unknown) => console.error('agentd:', error))

  ipcMain.on('agents:subscribe', ({ sender }) => sender.send('agents:list', agents))
  ipcMain.handle('menu:popup', ({ sender }, items: unknown) => {
    const list = (Array.isArray(items) ? items : []) as ({ id: unknown; label: unknown; checked?: unknown } | null)[]
    return new Promise<string | undefined>((resolve) => {
      const menu = Menu.buildFromTemplate(
        list.map((item) =>
          item ? { label: String(item.label), type: item.checked === undefined ? 'normal' : 'checkbox', checked: item.checked === true, click: () => resolve(String(item.id)) } : { type: 'separator' },
        ),
      )
      // The callback can come before the click: let the click win.
      menu.popup({ window: BrowserWindow.fromWebContents(sender) ?? undefined, callback: () => setTimeout(() => resolve(undefined), 50) })
    })
  })
  ipcMain.on('app:subscribeOpen', ({ sender }) => {
    if (opening) sender.send('app:open', opening)
    opening = undefined
  })
  // The kinds agentd can run: the CLIs that are installed.
  const hello = async () => (await call({ type: 'hello' })) as { kinds: AgentKind[]; labels?: Record<string, string> }
  const kinds = async () => (await hello()).kinds
  // Each with its CLI's name from its adapter (T63).
  ipcMain.handle('agents:kinds', async () => {
    const { labels } = await hello()
    return (await kinds()).map((kind) => ({ kind, label: labels?.[kind] ?? kind }))
  })
  // The picker's models (T69).
  ipcMain.handle('agents:models', async () => call({ type: 'models' }) as Promise<CliModels[]>)
  ipcMain.handle('agent:setModel', (_event, agent: unknown, kind: unknown, model: unknown, effort: unknown) =>
    call({ type: 'setModel', agent: String(agent), kind: kind as AgentKind, model: String(model), effort: effort == null ? undefined : String(effort) }),
  )
  // The New chat page's Open folder… (T71): only a folder you picked here, or a project a chat already has, starts a chat.
  const pickedFolders = new Set<string>()
  const pickFolder = async (sender: Electron.WebContents) => {
    const window = BrowserWindow.fromWebContents(sender)
    const options: Electron.OpenDialogOptions = { title: 'Choose the project folder', properties: ['openDirectory', 'createDirectory'] }
    const picked = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
    const folder = picked.filePaths[0]
    if (picked.canceled || !folder) return undefined
    pickedFolders.add(folder)
    return folder
  }
  ipcMain.handle('dialog:pickFolder', ({ sender }) => pickFolder(sender))
  ipcMain.handle('agents:new', async ({ sender }, kind: unknown, project: unknown) => {
    if (!(await kinds()).includes(kind as AgentKind)) throw new Error('Unknown agent kind')
    if (project !== undefined && typeof project !== 'string') throw new Error('Unknown project')
    // Another chat in a project you already have (T68): its own session branch, and no questions, as you answered them for the first.
    if (project !== undefined && agents.some((a) => a.project === project)) {
      return call({ type: 'launch', kind: kind as AgentKind, name: basename(project), workingDirectory: project, readOnly: false })
    }
    if (project !== undefined && !pickedFolders.has(project)) throw new Error('Unknown project')
    const window = BrowserWindow.fromWebContents(sender)
    const folder = project ?? (await pickFolder(sender))
    if (!folder) return undefined
    // The main agent coordinates and reads; its sub-agents do the writing (DESIGN.md §6).
    const launch = (git?: 'ask' | 'init') => call({ type: 'launch', kind: kind as AgentKind, name: basename(folder), workingDirectory: folder, readOnly: false, git })
    try {
      return await launch('ask')
    } catch (error) {
      if (!(error instanceof UiError) || error.code !== 'notGitRepo') throw error
    }
    // Each writer gets a branch of its own (T29), which needs a commit to start from.
    const question: Electron.MessageBoxOptions = {
      type: 'question',
      message: `${basename(folder)} isn't set up for git`,
      detail:
        'HussHuss gives each writing agent its own git branch, which needs a commit to start from.\n\n' +
        "Set up git runs git init here if needed and commits the folder's files as the first commit. Add a .gitignore first if some files shouldn't be committed.\n\n" +
        'Without git, writing agents share this folder and only one can work at a time.',
      buttons: ['Set up git', 'Continue without git', 'Cancel'],
      defaultId: 0,
      cancelId: 2,
    }
    const { response } = window ? await dialog.showMessageBox(window, question) : await dialog.showMessageBox(question)
    if (response === 2) return undefined
    return launch(response === 0 ? 'init' : undefined)
  })
  ipcMain.handle('agent:watch', async (_event, agent: unknown) => {
    await call({ type: 'watch', agent: String(agent) })
    watched.add(String(agent))
  })
  ipcMain.handle('agent:send', (_event, agent: unknown, text: unknown) => {
    if (typeof text !== 'string' || text.trim() === '') throw new Error('Expected message text')
    return call({ type: 'send', agent: String(agent), text })
  })
  ipcMain.handle('agent:respond', (_event, agent: unknown, request: unknown, answer: unknown) =>
    call({ type: 'respond', agent: String(agent), request: String(request), answer: answer as Answer }),
  )
  ipcMain.handle('agent:providerChoice', (_event, agent, issue, choice) => call({ type: 'providerChoice', agent: String(agent), issue: String(issue), choice }))
  ipcMain.handle('agent:interrupt', (_event, agent: unknown) => call({ type: 'interrupt', agent: String(agent) }))
  ipcMain.handle('agent:stop', (_event, agent: unknown) => call({ type: 'stop', agent: String(agent) }))
  ipcMain.handle('agent:handoff', (_event, agent, task, kind) => call({ type: 'handoff', agent: String(agent), task: String(task), kind }))
  ipcMain.handle('agent:fork', (_event, agent: unknown, message: unknown, text: unknown, worktree: unknown) =>
    call({ type: 'fork', agent: String(agent), message: message == null ? undefined : String(message), text: text == null ? undefined : String(text), worktree: worktree === 'same' ? 'same' : 'new' }),
  )
  ipcMain.handle('agent:mergeSession', (_event, agent: unknown) => call({ type: 'mergeSession', agent: String(agent) }))
  ipcMain.handle('agent:projectSettings', (_event, agent: unknown) => call({ type: 'projectSettings', agent: String(agent) }))
  ipcMain.handle('agent:setProjectSettings', (_event, agent: unknown, script: unknown, review: unknown) =>
    call({ type: 'setProjectSettings', agent: String(agent), script: String(script), review: review === true }),
  )
  ipcMain.handle('agent:allowTools', (_event, agent: unknown, tools: unknown) =>
    call({ type: 'allowTools', agent: String(agent), tools: Array.isArray(tools) ? tools.map(String) : [] }),
  )
  ipcMain.handle('agent:setReview', (_event, agent: unknown, on: unknown) => call({ type: 'setReview', agent: String(agent), on: on === true }))
  ipcMain.handle('agent:files', (_event, agent: unknown, folders: unknown) => call({ type: 'files', agent: String(agent), folders: Array.isArray(folders) ? folders.map(String) : [] }))
  ipcMain.handle('agent:history', (_event, agent: unknown) => call({ type: 'history', agent: String(agent) }))
  ipcMain.handle('agent:discardInfo', (_event, agent: unknown) => call({ type: 'discardInfo', agent: String(agent) }))
  ipcMain.handle('agent:discard', (_event, agent: unknown) => call({ type: 'discard', agent: String(agent) }))
  ipcMain.handle('review:diff', (_event, merge: unknown) => call({ type: 'reviewDiff', merge: String(merge) }))
  ipcMain.handle('agents:search', (_event, query: unknown) => call({ type: 'search', query: String(query) }))
  ipcMain.handle('agents:team', (_event, agent: unknown) => call({ type: 'team', agent: String(agent) }))
  ipcMain.handle('review:decide', (_event, merge: unknown, report: unknown, approve: unknown, feedback: unknown, rejected: unknown) =>
    call({ type: 'review', merge: String(merge), report: String(report), approve: approve === true, feedback: String(feedback ?? ''), rejected: Array.isArray(rejected) ? rejected.map(Number) : [] }),
  )
  // The setup screen (I2): agentd's checks plus where the app itself runs from.
  const doctor = async (rescan: boolean) => {
    const report = withAppLocation((await call({ type: 'doctor', rescan })) as DoctorReport)
    if (rescan) for (const listener of rescanned) listener()
    return report
  }
  ipcMain.handle('setup:doctor', (_event, rescan: unknown) => doctor(rescan === true))
  ipcMain.handle('setup:runFix', async (_event, check: unknown, action: unknown) => ((await call({ type: 'runFix', check: String(check) as DoctorCheck['id'], action: String(action) })) as { terminal: string }).terminal)
  ipcMain.handle('setup:setGeminiKey', async (_event, key: unknown) => withAppLocation((await call({ type: 'setGeminiKey', key: String(key) })) as DoctorReport))
  ipcMain.handle('setup:close', () => call({ type: 'closeSetup' }))
  ipcMain.handle('setup:choosePath', async ({ sender }, tool: unknown) => {
    const name = String(tool) as ToolName
    const window = BrowserWindow.fromWebContents(sender)
    const options: Electron.OpenDialogOptions = { title: `Choose ${name}`, buttonLabel: 'Use', properties: ['openFile', 'showHiddenFiles', 'treatPackageAsDirectory'] }
    const picked = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
    const file = picked.filePaths[0]
    if (picked.canceled || !file) return undefined
    await call({ type: 'setToolOverride', tool: name, path: file })
    return doctor(false)
  })
  ipcMain.handle('setup:moveToApplications', async ({ sender }) => {
    const window = BrowserWindow.fromWebContents(sender)
    const question: Electron.MessageBoxOptions = {
      type: 'question',
      message: 'Move HussHuss to Applications?',
      detail: 'HussHuss quits and opens again from Applications.',
      buttons: ['Move to Applications', 'Cancel'],
      defaultId: 0,
      cancelId: 1,
    }
    const { response } = window ? await dialog.showMessageBox(window, question) : await dialog.showMessageBox(question)
    return response === 0 && moveToApplications()
  })
  ipcMain.handle('terminal:open', async (_event, agent: unknown, cols: unknown, rows: unknown) => {
    const size = { cols: Number(cols), rows: Number(rows) }
    await call({ type: 'openTerminal', agent: String(agent), ...size })
    terminals.set(String(agent), size)
  })
  ipcMain.on('terminal:input', (_event, agent: unknown, data: unknown) => void call({ type: 'terminalInput', agent: String(agent), data: String(data) }).catch(() => undefined))
  ipcMain.on('terminal:resize', (_event, agent: unknown, cols: unknown, rows: unknown) => {
    const size = { cols: Number(cols), rows: Number(rows) }
    if (terminals.has(String(agent))) terminals.set(String(agent), size)
    void call({ type: 'resizeTerminal', agent: String(agent), ...size }).catch(() => undefined)
  })
  ipcMain.handle('terminal:close', (_event, agent: unknown) => {
    terminals.delete(String(agent))
    return call({ type: 'closeTerminal', agent: String(agent) })
  })
}

/** The app runs from a temporary read-only copy that macOS made of a downloaded app (App Translocation, PLATFORMS.md §3.1). */
export const isTranslocated = (): boolean => process.execPath.includes('/AppTranslocation/')

/**
 * Moves the app into Applications and relaunches it from there. agentd and the runners are started from the app's own
 * files and outlive it, so an app that runs from a translocated copy, the DMG or Downloads loses them when that place
 * goes away. Resolves false when it wasn't moved.
 */
export function moveToApplications(): boolean {
  try {
    return app.moveToApplicationsFolder({
      // Never replace a copy already in Applications without asking.
      conflictHandler: (conflict) =>
        dialog.showMessageBoxSync({
          type: 'question',
          message: conflict === 'existsAndRunning' ? 'HussHuss is already open from Applications' : 'Applications already has a HussHuss',
          detail: conflict === 'existsAndRunning' ? 'Switch to that one and quit this copy?' : 'Replace it with this copy? The one in Applications goes to the Trash.',
          buttons: [conflict === 'existsAndRunning' ? 'Switch' : 'Replace', 'Cancel'],
          defaultId: 0,
          cancelId: 1,
        }) === 0,
    })
  } catch (error) {
    console.error('moveToApplicationsFolder:', error)
    return false
  }
}

/** Adds the window's own check to agentd's: whether the packaged app runs from Applications. Not checked under `npm run dev`. */
function withAppLocation(report: DoctorReport): DoctorReport {
  if (!app.isPackaged || process.platform !== 'darwin') return report
  const inApplications = app.isInApplicationsFolder() && !isTranslocated()
  const check: DoctorCheck = inApplications
    ? { id: 'app-location', title: 'HussHuss in Applications', status: 'ok', message: 'HussHuss runs from your Applications folder.', required: false, actions: [] }
    : {
        id: 'app-location',
        title: 'HussHuss in Applications',
        status: 'warning',
        message: isTranslocated()
          ? 'HussHuss runs from a temporary copy macOS made of the download. Its agents need the app to stay where it is: move it to Applications.'
          : `HussHuss runs from ${app.getAppPath().replace(/\/Contents\/Resources\/app(\.asar)?$/, '')}. Its agents use the app's files, so move it to Applications before you start chats, or keep it where it is.`,
        required: false,
        actions: [{ kind: 'moveToApplications', id: 'move', label: 'Move to Applications' }],
      }
  return { ...report, checks: [...report.checks, check] }
}
