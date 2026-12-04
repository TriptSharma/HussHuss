import { contextBridge, ipcRenderer } from 'electron'
import type { HussHussAPI, Update } from './api'

const api: HussHussAPI = {
  attach(listener) {
    const handler = (_event: unknown, update: Update) => listener(update)
    ipcRenderer.on('agent:update', handler)
    ipcRenderer.send('agent:attach')
    return () => void ipcRenderer.removeListener('agent:update', handler)
  },
  send: (text) => ipcRenderer.invoke('agent:send', text),
  interrupt: () => ipcRenderer.invoke('agent:interrupt'),
}

contextBridge.exposeInMainWorld('husshuss', api)
