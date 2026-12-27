import { type ChildProcess, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { TmuxServer } from './server'
import { cleanEnvironment } from './tmux'

/** A control-mode `%output` line's data as the pane's bytes: tmux writes `\` and bytes below space as `\ooo`. */
export function unescapeOutput(data: Buffer): Buffer {
  const out = Buffer.alloc(data.length)
  let n = 0
  for (let i = 0; i < data.length; i++) {
    if (data[i] === 0x5c && i + 3 < data.length) {
      out[n++] = Number.parseInt(data.toString('latin1', i + 1, i + 4), 8)
      i += 3
    } else out[n++] = data[i]!
  }
  return out.subarray(0, n)
}

type Reply = (lines: Buffer[], ok: boolean) => void

/** Lines of scrollback a view starts with, above the screen. */
const SCROLLBACK = 1000

/**
 * A live view of one agent window for the raw terminal (T14). It has its own control-mode client on
 * a session grouped with the agents' session, so it can pick the window and size without moving
 * anyone else; the grouped session goes when the view closes. Output starts with a snapshot of the
 * screen, then streams the pane's bytes. When the pane's program ends, the snapshot is drawn again: tmux
 * drops the output it hasn't sent by then, often the last lines.
 */
export class PaneView {
  private readonly replies: Reply[] = []
  private block?: { lines: Buffer[]; ours: boolean; end: string; error: string }
  /** Set once the snapshot is out: earlier output is already in it. */
  private pane?: string
  /** Draws the snapshot again, once the pane's program has ended. */
  private onEnded?: () => void

  private constructor(
    private readonly child: ChildProcess,
    private readonly onData: (bytes: Buffer) => void,
  ) {
    let pending = Buffer.alloc(0)
    child.stdout!.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk])
      for (let nl = pending.indexOf(0x0a); nl >= 0; nl = pending.indexOf(0x0a)) {
        this.line(pending.subarray(0, nl))
        pending = pending.subarray(nl + 1)
      }
    })
    child.stdin!.on('error', () => undefined) // the client exited; 'close' reports it
  }

  /** Resolves once the snapshot has gone to `onData`; rejects if the window is gone. `onClose` runs when the view ends for any reason. */
  static open(server: TmuxServer, window: string, cols: number, rows: number, onData: (bytes: Buffer) => void, onClose: () => void): Promise<PaneView> {
    const session = `view-${randomUUID().slice(0, 8)}`
    const child = spawn(server.tmux.executable, [...server.tmux.baseArgs, '-C', 'new-session', '-t', TmuxServer.session, '-s', session], {
      env: cleanEnvironment(),
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    const view = new PaneView(child, onData)
    return new Promise((resolve, reject) => {
      child.once('close', () => {
        reject(new Error('tmux closed the view'))
        onClose()
      })
      child.once('error', reject)
      view.send('set-option destroy-unattached on')
      view.resize(cols, rows)
      const draw = (clear: string, drawn: (pane: string, dead: boolean) => void, failed = () => {}) => {
        let screen: Buffer[] = []
        // One line, so tmux runs all three before any more pane output: the cursor matches the capture.
        // A failing command ends the line, so a missing window only answers the first.
        // With recent scrollback: when a pane dies tmux scrolls it a line for "Pane is dead", so its first line is only there.
        // The screen's rows come last, so the cursor below still counts from the top of the view.
        view.send(
          `select-window -t ${window} ; capture-pane -p -e -S -${SCROLLBACK} -t ${window} ; display -p -t ${window} '#{cursor_x} #{cursor_y} #{pane_id} #{pane_dead}'`,
          (_, ok) => {
            if (!ok) failed()
          },
          (lines) => (screen = lines),
          (lines) => {
            const [x, y, pane, dead] = (lines[0]?.toString() ?? '').split(' ')
            const rows = screen.flatMap((line, i) => (i === 0 ? [line] : [Buffer.from('\r\n'), line]))
            onData(Buffer.concat([Buffer.from(`\x1b[0m\x1b[H${clear}`), ...rows, Buffer.from(`\x1b[0m\x1b[${Number(y) + 1};${Number(x) + 1}H`)]))
            drawn(pane!, dead === '1')
          },
        )
      }
      draw(
        '\x1b[2J',
        (pane, dead) => {
          view.pane = pane
          if (!dead) {
            view.onEnded = () => draw('\x1b[2J\x1b[3J', () => undefined) // 3J: the scrollback too, which is drawn again
            view.send(`refresh-client -B 'ended:${window}:#{pane_dead}'`) // checked once a second; on the window, since tmux skips dead panes
          }
          resolve(view)
        },
        () => {
          void view.close()
          reject(new Error(`no tmux window ${window}`))
        },
      )
    })
  }

  /** Keys typed in the view, as bytes for the pane. */
  input(bytes: Buffer): void {
    if (!this.pane || bytes.length === 0) return
    this.send(`send-keys -t ${this.pane} -H ${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join(' ')}`)
  }

  resize(cols: number, rows: number): void {
    const valid = (n: number) => Number.isInteger(n) && n > 0 && n <= 1000
    if (!valid(cols) || !valid(rows)) throw new Error(`bad terminal size ${cols}x${rows}`)
    this.send(`refresh-client -C ${cols}x${rows}`)
  }

  /** Detaches; tmux then removes the view's session. */
  close(): Promise<void> {
    return new Promise((resolve) => {
      if (this.child.exitCode !== null || this.child.signalCode !== null) return resolve()
      this.child.once('close', () => resolve())
      this.child.stdin!.end()
    })
  }

  /** One command line; `;` separates commands, and each gets its own reply handler (default: ignored). */
  private send(line: string, ...replies: Reply[]): void {
    const count = line.split(' ; ').length
    for (let i = 0; i < count; i++) this.replies.push(replies[i] ?? (() => undefined))
    if (this.child.stdin!.writable) this.child.stdin!.write(line + '\n')
  }

  private line(line: Buffer): void {
    const text = line.toString('latin1')
    if (this.block) {
      if (text !== this.block.end && text !== this.block.error) return void this.block.lines.push(line)
      const { lines, ours, error } = this.block
      this.block = undefined
      if (ours) this.replies.shift()?.(lines, text !== error)
      return
    }
    if (text.startsWith('%begin ')) {
      // `%begin <time> <number> <flags>`, closed by the %end or %error with the same fields; flags 1 marks this client's commands.
      const fields = text.slice('%begin'.length)
      this.block = { lines: [], ours: fields.endsWith(' 1'), end: `%end${fields}`, error: `%error${fields}` }
      return
    }
    // `%subscription-changed <name> <session> <window> <index> - : <value>`, also sent once with the first value.
    if (text.startsWith('%subscription-changed ended ') && text.endsWith(' : 1')) return this.onEnded?.()
    const prefix = `%output ${this.pane} `
    if (this.pane && text.startsWith(prefix)) this.onData(unescapeOutput(line.subarray(prefix.length)))
  }
}
