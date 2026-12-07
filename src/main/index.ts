import { join } from 'node:path'
import { BrowserWindow, app, shell } from 'electron'
import { APP_NAME } from '../core/identity'
import { serveAgents } from './agents'
import { setAppMenu } from './menu'

function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    title: APP_NAME,
    width: 900,
    height: 600,
    minWidth: 720,
    minHeight: 480,
    titleBarStyle: 'hiddenInset',
    show: false,
    webPreferences: { preload: join(__dirname, '../preload/index.js'), contextIsolation: true, sandbox: true },
  })
  window.once('ready-to-show', () => window.show())
  // Links in agent output open in the browser, never in the app window.
  const openExternal = (url: string) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
  }
  window.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url)
    return { action: 'deny' }
  })
  window.webContents.on('will-navigate', (event, url) => {
    event.preventDefault()
    openExternal(url)
  })
  if (process.env.ELECTRON_RENDERER_URL) void window.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void window.loadFile(join(__dirname, '../renderer/index.html'))
  return window
}

void app.whenReady().then(() => {
  setAppMenu()
  serveAgents(() => BrowserWindow.getAllWindows()[0] ?? createWindow())
  createWindow()
})
// Mac behaviour: closing the window keeps the app; the Dock icon reopens it. Agents run in agentd either way.
app.on('window-all-closed', () => {})
app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow()
})
