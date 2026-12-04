// The pane's input line, fed raw terminal bytes (DESIGN.md §3.3, spikes/FINDINGS.md "Pane input
// spike"). Raw mode avoids the terminal's 1024-byte line limit; bracketed paste keeps a pasted block,
// newlines included, as one part of one message.

const PASTE_START = '\x1b[200~'
const PASTE_END = '\x1b[201~'

/** Length of the longest end of `text` that could be the start of `marker`. */
export function partialSuffix(text: string, marker: string): number {
  for (let n = Math.min(marker.length - 1, text.length); n > 0; n--) {
    if (marker.startsWith(text.slice(-n))) return n
  }
  return 0
}

type Segment = { kind: 'typed' | 'paste'; text: string }

export class LineEditor {
  private segments: Segment[] = []
  /** An escape sequence split across reads. */
  private pending = ''
  private inPaste = false
  private pasteBuffer = ''
  private readonly decoder = new TextDecoder('utf-8')

  constructor(
    private readonly onSubmit: (text: string, shown: string) => void,
    private readonly onInterrupt: () => void,
  ) {}

  get text(): string {
    return this.segments.map((s) => s.text).join('')
  }

  /** The line as shown: pastes collapse to `[pasted N chars, L lines]`. */
  get display(): string {
    return this.segments
      .map((s) => {
        if (s.kind === 'typed') return s.text
        const lines = s.text.split('\n').length
        return `[pasted ${s.text.length} chars${lines > 1 ? `, ${lines} lines` : ''}]`
      })
      .join('')
  }

  clear(): void {
    this.segments = []
  }

  feed(data: Uint8Array): void {
    const s = this.pending + this.decoder.decode(data, { stream: true })
    this.pending = ''
    let i = 0
    while (i < s.length) {
      if (this.inPaste) {
        const end = s.indexOf(PASTE_END, i)
        if (end < 0) {
          const keep = partialSuffix(s.slice(i), PASTE_END)
          this.pasteBuffer += s.slice(i, s.length - keep)
          this.pending = s.slice(s.length - keep)
          return
        }
        this.pasteBuffer += s.slice(i, end)
        i = end + PASTE_END.length
        const pasted = this.pasteBuffer.replaceAll('\r\n', '\n').replaceAll('\r', '\n')
        this.pasteBuffer = ''
        this.inPaste = false
        if (pasted) this.segments.push({ kind: 'paste', text: pasted })
        continue
      }
      const c = s[i]!
      if (c === '\x1b') {
        const rest = s.slice(i)
        if (rest.startsWith(PASTE_START)) {
          this.inPaste = true
          i += PASTE_START.length
          continue
        }
        if (rest.length < PASTE_START.length && PASTE_START.startsWith(rest)) {
          this.pending = rest // wait for the rest of the sequence
          return
        }
        if (rest.startsWith('\x1b[')) {
          // Arrows and function keys: ignored. Skip to the final byte.
          let k = i + 2
          while (k < s.length && !(s[k]! >= '\x40' && s[k]! <= '\x7e')) k++
          if (k >= s.length) {
            this.pending = rest
            return
          }
          i = k + 1
          continue
        }
        i += 2 // ESC plus one key (Alt combinations)
        continue
      }
      if (c === '\r' || c === '\n') this.submit()
      else if (c === '\x7f' || c === '\b') this.backspace()
      else if (c === '\x03') this.onInterrupt()
      else if (c === '\x15') this.segments = []
      else if (c >= ' ') this.type(c)
      i++
    }
  }

  private type(c: string): void {
    const last = this.segments.at(-1)
    if (last?.kind === 'typed') last.text += c
    else this.segments.push({ kind: 'typed', text: c })
  }

  private backspace(): void {
    const last = this.segments.at(-1)
    if (!last) return
    const chars = Array.from(last.text) // whole characters, not UTF-16 halves
    if (last.kind === 'paste' || chars.length <= 1) this.segments.pop() // a paste goes as one unit
    else last.text = chars.slice(0, -1).join('')
  }

  private submit(): void {
    const text = this.text
    const shown = this.display
    this.segments = []
    if (text.trim()) this.onSubmit(text, shown)
  }
}
