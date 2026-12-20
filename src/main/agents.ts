import { spawn } from 'node:child_process'
import { mkdirSync, openSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { BrowserWindow, Menu, Notification, app, dialog, ipcMain } from 'electron'
import type { AgentKind, Answer } from '../core/agent/interface'
import { UiClient, UiError } from '../core/ui-client'
import { supportDir, uiSocketPath } from '../core/paths'
import type { AgentInfo, UiCall } from '../core/ui-protocol'
import type { OpenTarget } from '../preload/api'
import { notifier } from './notifier'

// The window process is only a client of agentd (DESIGN.md §3.1): it starts agentd when none answers,
// and relays between agentd's UI socket and the renderer.

const agentdScript = join(__dirname, 'agentd.js')
const tmuxConfig = app.isPackaged ? join(process.resourcesPath, 'tmux.conf') : join(app.getAppPath(), 'config/tmux.conf')

let client: UiClient | undefined
let connecting: Promise<UiClient> | undefined
let agents: AgentInfo[] = []
/** Agents the renderer watches; watched again after agentd restarts. */
const watched = new Set<string>()
/** Open raw terminals and their sizes; reopened after agentd restarts. */
const terminals = new Map<string, { cols: number; rows: number }>()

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
  },
  backlog: (agent: string, entries: unknown) => broadcast('agent:backlog', agent, entries),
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
  const stamp = String(statSync(agentdScript).mtimeMs)
  const found = await UiClient.connect(uiSocketPath(), handlers).catch(() => undefined)
  if (found) {
    const { stamp: theirs } = (await found.call({ type: 'hello' })) as { stamp: string }
    if (theirs === stamp) return adopt(found)
    // An agentd from another build: replace it. Its agents keep running and the new one reattaches them;
    // one from before T20 refuses while it runs agents, so it stays.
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
  spawn(process.execPath, [agentdScript, '--tmux-config', tmuxConfig], {
    detached: true, // outlives the app, and with it the agents
    stdio: ['ignore', log, log],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  }).unref()
  for (let attempt = 0; attempt < 50; attempt++) {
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
  // The kinds agentd can run: the CLIs that are installed, and the fake agent in development.
  const hello = async () => (await call({ type: 'hello' })) as { kinds: AgentKind[]; labels?: Record<string, string> }
  const kinds = async () => (await hello()).kinds.filter((kind) => kind !== 'fake' || !app.isPackaged)
  // Each with its CLI's name from its adapter (T63).
  ipcMain.handle('agents:kinds', async () => {
    const { labels } = await hello()
    return (await kinds()).map((kind) => ({ kind, label: labels?.[kind] ?? kind }))
  })
  ipcMain.handle('agents:new', async ({ sender }, kind: unknown, project: unknown) => {
    if (!(await kinds()).includes(kind as AgentKind)) throw new Error('Unknown agent kind')
    // Another chat in a project you already have (T68): its own session branch, and no questions, as you answered them for the first.
    if (project !== undefined) {
      if (typeof project !== 'string' || !agents.some((a) => a.project === project)) throw new Error('Unknown project')
      return call({ type: 'launch', kind: kind as AgentKind, name: basename(project), workingDirectory: project, readOnly: false })
    }
    const window = BrowserWindow.fromWebContents(sender)
    const options: Electron.OpenDialogOptions = { title: 'Choose the project folder', properties: ['openDirectory', 'createDirectory'] }
    const picked = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
    const folder = picked.filePaths[0]
    if (picked.canceled || !folder) return undefined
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
  ipcMain.handle('agent:interrupt', (_event, agent: unknown) => call({ type: 'interrupt', agent: String(agent) }))
  ipcMain.handle('agent:stop', (_event, agent: unknown) => call({ type: 'stop', agent: String(agent) }))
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
  ipcMain.handle('agent:discardInfo', (_event, agent: unknown) => call({ type: 'discardInfo', agent: String(agent) }))
  ipcMain.handle('agent:discard', (_event, agent: unknown) => call({ type: 'discard', agent: String(agent) }))
  ipcMain.handle('review:diff', (_event, merge: unknown) => call({ type: 'reviewDiff', merge: String(merge) }))
  ipcMain.handle('agents:search', (_event, query: unknown) => call({ type: 'search', query: String(query) }))
  ipcMain.handle('agents:team', (_event, agent: unknown) => call({ type: 'team', agent: String(agent) }))
  ipcMain.handle('review:decide', (_event, merge: unknown, report: unknown, approve: unknown, feedback: unknown, rejected: unknown) =>
    call({ type: 'review', merge: String(merge), report: String(report), approve: approve === true, feedback: String(feedback ?? ''), rejected: Array.isArray(rejected) ? rejected.map(Number) : [] }),
  )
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
