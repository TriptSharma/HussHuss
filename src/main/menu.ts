import { BrowserWindow, Menu, type MenuItemConstructorOptions, app } from 'electron'
import type { Command } from '../preload/api'

/** The app menu (T41): every shortcut lives here, where macOS shows it, and each sends its command to the window. */
export function setAppMenu(updates: { check(): void; prerelease: boolean; setPrerelease(on: boolean): void }): void {
  const item = (label: string, accelerator: string, command: Command): MenuItemConstructorOptions => ({
    label,
    accelerator,
    id: command,
    click: (_item, window) => (window instanceof BrowserWindow ? window : BrowserWindow.getAllWindows()[0])?.webContents.send('app:command', command),
  })
  const separator: MenuItemConstructorOptions = { type: 'separator' }
  const develop: MenuItemConstructorOptions[] = app.isPackaged ? [] : [{ role: 'reload' }, { role: 'toggleDevTools' }, separator]
  const template: MenuItemConstructorOptions[] = [
    {
      role: 'appMenu',
      submenu: [
        { role: 'about' },
        { label: 'Check for Updates…', click: () => updates.check() },
        { label: 'Include Pre-releases in Updates', type: 'checkbox', checked: updates.prerelease, click: (menuItem) => updates.setPrerelease(menuItem.checked) },
        separator,
        { label: 'Setup…', id: 'setup', click: (_item, window) => (window instanceof BrowserWindow ? window : BrowserWindow.getAllWindows()[0])?.webContents.send('app:command', 'setup' satisfies Command) },
        separator,
        { role: 'services' },
        separator,
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        separator,
        { role: 'quit' },
      ],
    },
    {
      label: 'File',
      submenu: [item('New Chat', 'CmdOrCtrl+N', 'newChat'), item('New Codex Chat', 'Alt+CmdOrCtrl+N', 'newCodexChat'), item('New Antigravity Chat', 'Alt+Shift+CmdOrCtrl+N', 'newAgyChat'), separator, item('Go to Chat…', 'CmdOrCtrl+K', 'switcher'), item('Search Chats', 'CmdOrCtrl+F', 'search'), separator, { role: 'close' }],
    },
    { role: 'editMenu' },
    { label: 'Chat', submenu: [item('Stop', 'CmdOrCtrl+.', 'stop'), item('Fork from Last Reply', 'CmdOrCtrl+D', 'fork')] },
    {
      label: 'View',
      submenu: [item('Session Panel', 'Shift+CmdOrCtrl+A', 'tree'), item('Terminal', 'Ctrl+`', 'terminal'), separator, ...develop, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, separator, { role: 'togglefullscreen' }],
    },
    { role: 'windowMenu' },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}
