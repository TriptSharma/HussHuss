import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type WebContents, ipcMain } from 'electron'
import { FakeAgentAdapter } from '../core/agent/fake'
import { AgentStatusTracker } from '../core/agent/interface'
import type { Entry, Update } from '../preload/api'

/**
 * One fake agent session for the chat view, served over IPC.
 * shortcut: a single in-process fake; swap for agentd's sessions once the UI protocol exists.
 */
export async function serveChat(): Promise<void> {
  const session = await new FakeAgentAdapter().launch({
    agentID: 'fake',
    name: 'Fake agent',
    workingDirectory: mkdtempSync(join(tmpdir(), 'husshuss-fake-')),
    readOnly: false,
    agentToken: '',
  })
  const log: Entry[] = []
  const viewers = new Set<WebContents>()
  const publish = (to: WebContents, update: Update) => {
    if (!to.isDestroyed()) to.send('agent:update', update)
  }

  // A reloaded window attaches again and starts over from the backlog.
  ipcMain.on('agent:attach', ({ sender }) => {
    publish(sender, { backlog: log })
    if (!viewers.has(sender)) sender.once('destroyed', () => viewers.delete(sender))
    viewers.add(sender)
  })
  ipcMain.handle('agent:send', (_event, text: unknown) => {
    if (typeof text !== 'string' || text.trim() === '') throw new Error('Expected message text')
    return session.send({ text, author: 'user' })
  })
  ipcMain.handle('agent:interrupt', () => session.interrupt())

  const tracker = new AgentStatusTracker()
  for await (const event of session.events) {
    tracker.apply(event)
    const entry = { event, status: tracker.status }
    log.push(entry)
    for (const viewer of viewers) publish(viewer, { entry })
  }
}
