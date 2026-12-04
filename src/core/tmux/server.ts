import { randomUUID } from 'node:crypto'
import { APP_NAME } from '../identity'
import { type Tmux, shellCommand } from './tmux'

export interface TmuxWindow {
  /** tmux window id, e.g. `@3`. */
  id: string
  name: string
  /** Missing for the placeholder `home` window. */
  agentID?: string
  /** The process has exited; `remain-on-exit` keeps the pane so its last output can be read. */
  isDead: boolean
  exitStatus?: number
}

export interface WindowOptions {
  /** Stored in the `@agent` window option, so agentd can match windows to agents after a restart. */
  agentID: string
  name: string
  command: string[]
  directory: string
  environment?: Record<string, string>
}

/**
 * The app's tmux server: one session, `agents`, with one window per agent (DESIGN.md §3.4).
 * Windows are addressed by tmux window id and carry their agent's id in the `@agent` option.
 */
export class TmuxServer {
  static readonly session = 'agents'

  constructor(readonly tmux: Tmux) {}

  async isRunning(): Promise<boolean> {
    try {
      await this.tmux.run(['has-session', '-t', TmuxServer.session])
      return true
    } catch {
      return false
    }
  }

  /** Starts the server and its session if needed. A placeholder `home` window keeps the session alive with no agents. */
  async start(): Promise<void> {
    if (await this.isRunning()) return
    const banner = `echo '${APP_NAME}: agents run in the other windows of this session.'; exec tail -f /dev/null`
    try {
      await this.tmux.run(['new-session', '-d', '-s', TmuxServer.session, '-n', 'home', shellCommand(['/bin/sh', '-c', banner])])
    } catch (error) {
      if (!(await this.isRunning())) throw error // otherwise a concurrent call started it first
    }
  }

  /** Starts `command` in a new background window and resolves with the window id. */
  async createWindow(options: WindowOptions): Promise<string> {
    await this.start()
    const args = ['new-window', '-d', '-P', '-F', '#{window_id}', '-t', `${TmuxServer.session}:`, '-n', options.name, '-c', options.directory]
    for (const [key, value] of Object.entries(options.environment ?? {}).sort()) args.push('-e', `${key}=${value}`)
    const id = (await this.tmux.run([...args, shellCommand(options.command)])).trim()
    await this.tmux.run(['set-option', '-w', '-t', id, '@agent', options.agentID])
    return id
  }

  async killWindow(id: string): Promise<void> {
    await this.tmux.run(['kill-window', '-t', id])
  }

  async windows(): Promise<TmuxWindow[]> {
    if (!(await this.isRunning())) return []
    const format = ['#{window_id}', '#{window_name}', '#{@agent}', '#{pane_dead}', '#{pane_dead_status}'].join('\t')
    const out = await this.tmux.run(['list-windows', '-t', TmuxServer.session, '-F', format])
    return out
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [id = '', name = '', agentID = '', dead = '', status = ''] = line.split('\t')
        return {
          id,
          name,
          agentID: agentID || undefined,
          isDead: dead === '1',
          exitStatus: status === '' ? undefined : Number(status),
        }
      })
  }

  /**
   * Types `text` into the window through a paste buffer: no length limit, and bracketed paste when
   * the program asked for it (agent-runner does). Each paste uses its own buffer.
   */
  async paste(text: string, window: string, pressEnter = false): Promise<void> {
    const buffer = `paste-${randomUUID()}`
    await this.tmux.run(['load-buffer', '-b', buffer, '-'], text)
    await this.tmux.run(['paste-buffer', '-b', buffer, '-d', '-p', '-t', window])
    if (pressEnter) await this.sendKeys(['Enter'], window)
  }

  /** tmux key names, e.g. `Enter`, `C-c`. */
  async sendKeys(keys: string[], window: string): Promise<void> {
    await this.tmux.run(['send-keys', '-t', window, ...keys])
  }

  /** The pane's whole scrollback, wrapped lines joined. */
  capture(window: string): Promise<string> {
    return this.tmux.run(['capture-pane', '-p', '-J', '-S', '-', '-t', window])
  }

  /** Stops the server and every agent in it. */
  async kill(): Promise<void> {
    if (await this.isRunning()) await this.tmux.run(['kill-server'])
  }
}
