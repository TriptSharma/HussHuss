import { contextBridge, ipcRenderer } from 'electron'
import type { AgentInfo, Entry, HussHussAPI } from './api'

const on = <A extends unknown[]>(channel: string, listener: (...args: A) => void) => {
  const handler = (_event: unknown, ...args: unknown[]) => listener(...(args as A))
  ipcRenderer.on(channel, handler)
  return () => void ipcRenderer.removeListener(channel, handler)
}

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
  menu: (items) => ipcRenderer.invoke('menu:popup', items),
  kinds: () => ipcRenderer.invoke('agents:kinds'),
  newChat: (kind) => ipcRenderer.invoke('agents:new', kind),
  watch(agent, listener) {
    // Entries that arrive before the backlog are already in it.
    let ready = false
    const offEntry = on('agent:entry', (id: string, entry: Entry) => id === agent && ready && listener({ entry }))
    const offBacklog = on('agent:backlog', (id: string, backlog: Entry[]) => {
      if (id !== agent) return
      ready = true
      listener({ backlog })
    })
    void ipcRenderer.invoke('agent:watch', agent)
    return () => (offEntry(), offBacklog())
  },
  send: (agent, text) => ipcRenderer.invoke('agent:send', agent, text),
  respond: (agent, request, answer) => ipcRenderer.invoke('agent:respond', agent, request, answer),
  interrupt: (agent) => ipcRenderer.invoke('agent:interrupt', agent),
  stop: (agent) => ipcRenderer.invoke('agent:stop', agent),
  resume: (agent) => ipcRenderer.invoke('agent:resume', agent),
  fork: (agent, message, text, worktree) => ipcRenderer.invoke('agent:fork', agent, message, text, worktree),
  mergeSession: (agent) => ipcRenderer.invoke('agent:mergeSession', agent),
  projectSettings: (agent) => ipcRenderer.invoke('agent:projectSettings', agent),
  setProjectSettings: (agent, script, review) => ipcRenderer.invoke('agent:setProjectSettings', agent, script, review),
  setReview: (agent, on) => ipcRenderer.invoke('agent:setReview', agent, on),
  discardInfo: (agent) => ipcRenderer.invoke('agent:discardInfo', agent),
  discard: (agent) => ipcRenderer.invoke('agent:discard', agent),
  reviewDiff: (merge) => ipcRenderer.invoke('review:diff', merge),
  search: (query) => ipcRenderer.invoke('agents:search', query),
  decideReview: (merge, report, approve, feedback, rejected) => ipcRenderer.invoke('review:decide', merge, report, approve, feedback, rejected),
  async openTerminal(agent, cols, rows, listener) {
    const off = on('terminal:data', (id: string, data: Uint8Array) => id === agent && listener(data))
    try {
      await ipcRenderer.invoke('terminal:open', agent, cols, rows)
    } catch (error) {
      off()
      throw error
    }
    return () => (off(), void ipcRenderer.invoke('terminal:close', agent).catch(() => undefined))
  },
  terminalInput: (agent, data) => ipcRenderer.send('terminal:input', agent, data),
  resizeTerminal: (agent, cols, rows) => ipcRenderer.send('terminal:resize', agent, cols, rows),
}

contextBridge.exposeInMainWorld('husshuss', api)
export type { AgentInfo }
