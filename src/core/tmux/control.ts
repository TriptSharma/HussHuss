import { type ChildProcess, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { AsyncQueue } from '../async-queue'
import { TmuxServer } from './server'
import { cleanEnvironment } from './tmux'

/**
 * What agentd hears from tmux in control mode. Pane output is switched off: agent output reaches
 * agentd through agent-runner, so control mode is only for window lifecycle.
 */
export type TmuxEvent =
  | { type: 'windowAdded'; window: string }
  | { type: 'windowClosed'; window: string }
  | { type: 'windowRenamed'; window: string; name: string }
  | { type: 'paneDied'; window: string; exitStatus?: number }
  /** The server stopped or the session is gone; no more events follow. */
  | { type: 'exited' }

/** Turns control-mode lines into events. Lines inside `%begin`…`%end` blocks are command replies and are skipped. */
export class TmuxControlParser {
  /** The subscription that reports pane deaths; tmux has no built-in notification for them. */
  static readonly deadSubscription = 'dead'
  private inReply = false

  feed(line: string): TmuxEvent | undefined {
    if (this.inReply) {
      if (line.startsWith('%end ') || line.startsWith('%error ')) this.inReply = false
      return undefined
    }
    const [command, first, ...rest] = line.split(' ')
    switch (command) {
      case '%begin':
        this.inReply = true
        return undefined
      case '%window-add':
        return first ? { type: 'windowAdded', window: first } : undefined
      case '%window-close':
      case '%unlinked-window-close':
        return first ? { type: 'windowClosed', window: first } : undefined
      case '%window-renamed':
        return first ? { type: 'windowRenamed', window: first, name: rest.join(' ') } : undefined
      case '%exit':
        return { type: 'exited' }
      case '%subscription-changed': {
        // %subscription-changed dead $0 @1 1 %1 : 1 3   (value: pane_dead, then pane_dead_status)
        const colon = line.indexOf(' : ')
        if (colon < 0) return undefined
        const head = line.slice(0, colon).split(' ')
        const [dead, status] = line.slice(colon + 3).split(' ')
        const window = head[3]
        if (head[1] !== TmuxControlParser.deadSubscription || dead !== '1' || !window) return undefined
        return { type: 'paneDied', window, exitStatus: status ? Number(status) : undefined }
      }
      default:
        return undefined
    }
  }
}

/**
 * A control-mode client (`tmux -C`) attached to the app's session. `events` ends when the server
 * exits or `close()` detaches; closing never stops the server or its agents.
 */
export class TmuxControlClient {
  readonly events = new AsyncQueue<TmuxEvent>()

  private constructor(private readonly child: ChildProcess) {}

  static async attach(server: TmuxServer): Promise<TmuxControlClient> {
    await server.start()
    const child = spawn(
      server.tmux.executable,
      [...server.tmux.baseArgs, '-C', 'attach-session', '-f', 'no-output,ignore-size', '-t', TmuxServer.session],
      { env: cleanEnvironment(), stdio: ['pipe', 'pipe', 'ignore'] },
    )
    const client = new TmuxControlClient(child)
    const parser = new TmuxControlParser()
    const lines = createInterface({ input: child.stdout! })
    lines.on('line', (line) => {
      const event = parser.feed(line)
      if (event) client.events.push(event)
    })
    lines.on('close', () => client.events.end())
    client.send(`refresh-client -B '${TmuxControlParser.deadSubscription}:%*:#{pane_dead} #{pane_dead_status}'`)
    return client
  }

  /** Sends a tmux command on the control connection. Its reply is skipped by the parser. */
  send(command: string): void {
    this.child.stdin?.write(command + '\n')
  }

  /** Detaches (end of input detaches a control client) and waits for the client process to exit. */
  close(): Promise<void> {
    return new Promise((resolve) => {
      if (this.child.exitCode !== null || this.child.signalCode !== null) return resolve()
      this.child.once('close', () => resolve())
      this.child.stdin?.end()
    })
  }
}
