import { join } from 'node:path'
import { BrowserWindow, app, dialog, shell } from 'electron'
import { APP_NAME } from '../core/identity'
import { isTranslocated, moveToApplications, serveAgents } from './agents'
import { setAppMenu } from './menu'
import { checkForUpdates, readUpdateSettings, serveUpdates, setAllowPrerelease } from './updater'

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

/**
 * A downloaded app opened where it is runs from a temporary copy (App Translocation). agentd and the runners would start
 * from it and outlive it, so offer to move the app first, before agentd starts (PLATFORMS.md §3.1). An app merely outside
 * Applications is only flagged on the setup screen.
 */
function offerMove(): void {
  if (!app.isPackaged || process.platform !== 'darwin' || !isTranslocated()) return
  const response = dialog.showMessageBoxSync({
    type: 'question',
    message: 'Move HussHuss to Applications?',
    detail: "macOS runs this download from a temporary copy. HussHuss's agents keep running after you quit and need the app to stay in one place.",
    buttons: ['Move to Applications', 'Not Now'],
    defaultId: 0,
    cancelId: 1,
  })
  if (response === 0) moveToApplications() // relaunches from Applications when it works
}

void app.whenReady().then(() => {
  offerMove()
  setAppMenu({ check: () => void checkForUpdates(true), prerelease: readUpdateSettings().allowPrerelease, setPrerelease: setAllowPrerelease })
  serveAgents(() => BrowserWindow.getAllWindows()[0] ?? createWindow())
  serveUpdates()
  createWindow()
})
// Mac behaviour: closing the window keeps the app; the Dock icon reopens it. Agents run in agentd either way.
app.on('window-all-closed', () => {})
app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow()
})
