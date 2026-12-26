import { contextBridge, ipcRenderer } from 'electron'
import type { AgentInfo, Entry, HussHussAPI } from './api'

const on = <A extends unknown[]>(channel: string, listener: (...args: A) => void) => {
  const handler = (_event: unknown, ...args: unknown[]) => listener(...(args as A))
  ipcRenderer.on(channel, handler)
  return () => void ipcRenderer.removeListener(channel, handler)
}

/** Electron puts "Error invoking remote method '<channel>': UiError: <code>: " before a failed call's message: you see only the message. */
const invoke = (channel: string, ...args: unknown[]) =>
  ipcRenderer.invoke(channel, ...args).catch((error: unknown) => {
    throw new Error(cleanMessage(error instanceof Error ? error.message : String(error)))
  })

const cleanMessage = (message: string): string => message.replace(/^Error invoking remote method '[^']+': (\w+: )?([a-z]+[A-Z]\w*: )?/, '')

const api: HussHussAPI = {
  onAgents(listener) {
    const off = on('agents:list', listener)
    ipcRenderer.send('agents:subscribe')
    return off
  },
  onOpen(listener) {
    const off = on('app:open', listener)
    ipcRenderer.send('app:subscribeOpen')
    return off
  },
  onCommand: (listener) => on('app:command', listener),
  menu: (items) => invoke('menu:popup', items),
  kinds: () => invoke('agents:kinds'),
  models: () => invoke('agents:models'),
  setModel: (agent, kind, model, effort) => invoke('agent:setModel', agent, kind, model, effort),
  newChat: (kind, project) => invoke('agents:new', kind, project),
  pickFolder: () => invoke('dialog:pickFolder'),
  watch(agent, listener) {
    // Entries that arrive before the backlog are already in it.
    let ready = false
    const offOutput = on('agent:commandOutput', (id: string, commandOutput: { id: string; output: string }) => id === agent && ready && listener({ commandOutput }))
    const offEntry = on('agent:entry', (id: string, entry: Entry) => id === agent && ready && listener({ entry }))
    const offBacklog = on('agent:backlog', (id: string, backlog: Entry[]) => {
      if (id !== agent) return
      ready = true
      listener({ backlog })
    })
    void invoke('agent:watch', agent)
    return () => (offOutput(), offEntry(), offBacklog())
  },
  send: (agent, text) => invoke('agent:send', agent, text),
  respond: (agent, request, answer) => invoke('agent:respond', agent, request, answer),
  providerChoice: (agent, issue, choice) => invoke('agent:providerChoice', agent, issue, choice),
  interrupt: (agent) => invoke('agent:interrupt', agent),
  stop: (agent) => invoke('agent:stop', agent),
  handoff: (agent, task, kind) => invoke('agent:handoff', agent, task, kind),
  fork: (agent, message, text, worktree) => invoke('agent:fork', agent, message, text, worktree),
  mergeSession: (agent) => invoke('agent:mergeSession', agent),
  projectSettings: (agent) => invoke('agent:projectSettings', agent),
  setProjectSettings: (agent, script, review) => invoke('agent:setProjectSettings', agent, script, review),
  setReview: (agent, on) => invoke('agent:setReview', agent, on),
  allowTools: (agent, tools) => invoke('agent:allowTools', agent, tools),
  files: (agent, folders) => invoke('agent:files', agent, folders),
  history: (agent) => invoke('agent:history', agent),
  discardInfo: (agent) => invoke('agent:discardInfo', agent),
  discard: (agent) => invoke('agent:discard', agent),
  reviewDiff: (merge) => invoke('review:diff', merge),
  search: (query) => invoke('agents:search', query),
  team: (agent) => invoke('agents:team', agent),
  decideReview: (merge, report, approve, feedback, rejected) => invoke('review:decide', merge, report, approve, feedback, rejected),
  doctor: (rescan) => invoke('setup:doctor', rescan === true),
  runFix: (check, action) => invoke('setup:runFix', check, action),
  setGeminiKey: (key) => invoke('setup:setGeminiKey', key),
  closeSetup: () => invoke('setup:close'),
  choosePath: (tool) => invoke('setup:choosePath', tool),
  moveToApplications: () => invoke('setup:moveToApplications'),
  async openTerminal(agent, cols, rows, listener) {
    const off = on('terminal:data', (id: string, data: Uint8Array) => id === agent && listener(data))
    try {
      await invoke('terminal:open', agent, cols, rows)
    } catch (error) {
      off()
      throw error
    }
    return () => (off(), void invoke('terminal:close', agent).catch(() => undefined))
  },
  terminalInput: (agent, data) => ipcRenderer.send('terminal:input', agent, data),
  resizeTerminal: (agent, cols, rows) => ipcRenderer.send('terminal:resize', agent, cols, rows),
  onUpdate(listener) {
    const off = on('update:state', listener)
    ipcRenderer.send('update:subscribe')
    return off
  },
  update: (action) => ipcRenderer.invoke('update:action', action),
}

contextBridge.exposeInMainWorld('husshuss', api)
export type { AgentInfo }
