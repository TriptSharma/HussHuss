import type { AgentEvent, Answer, RequestKind } from '../core/agent/interface'

// What the tmux pane shows (DESIGN.md §3.3): the common events as a readable transcript, with the
// input line drawn at the bottom.

const DIM = '\x1b[2m'
const BOLD = '\x1b[1m'
const CYAN = '\x1b[36m'
const YELLOW = '\x1b[33m'
const GREEN = '\x1b[32m'
const RED = '\x1b[31m'
const RESET = '\x1b[0m'

export interface Output {
  write(text: string): unknown
  columns?: number
}

/** Agent output above, the input line below it. Output keeps OPOST, so `\n` still returns the cursor. */
export class Screen {
  /** An agent line is still streaming, so the input line isn't drawn. */
  midLine = false

  constructor(
    private readonly out: Output,
    private readonly inputLine: () => string,
  ) {}

  write(text: string, end = '\n'): void {
    const all = text + end
    let output = this.midLine ? '' : '\r\x1b[K' // remove the input line before printing
    output += all
    this.midLine = !all.endsWith('\n')
    if (!this.midLine) output += this.prompt()
    this.out.write(output)
  }

  redraw(): void {
    if (!this.midLine) this.out.write('\r\x1b[K' + this.prompt())
  }

  private prompt(): string {
    let shown = this.inputLine()
    const room = Math.max(10, (this.out.columns ?? 80) - 4)
    if (shown.length > room) shown = '…' + shown.slice(-(room - 1))
    return `${DIM}›${RESET} ${shown}`
  }
}

const short = (text: string, max = 200) => (text.length > max ? `${text.slice(0, 120)}… [${text.length} chars]` : text)
const firstLine = (text: string) => short(text.split('\n')[0] ?? '', 100)

export function render(screen: Screen, event: AgentEvent): void {
  const endText = () => screen.midLine && screen.write('')
  switch (event.type) {
    case 'userMessage': {
      endText()
      const who = event.message.author === 'user' ? 'you' : event.message.author
      return screen.write(`${BOLD}› ${who}:${RESET} ${short(event.message.text)}`)
    }
    case 'messageStarted':
      endText()
      return screen.write(`${CYAN}●${RESET} `, '')
    case 'textDelta':
      return screen.write(event.text, '')
    case 'messageFinished':
      return void endText()
    case 'toolCallStarted':
      endText()
      return screen.write(`  ${DIM}⎿${RESET} ${event.call.name.padEnd(6)} ${event.call.summary}`)
    case 'toolCallFinished': {
      const { result } = event
      if (result.isError) return screen.write(`    ${RED}✗ ${firstLine(result.output)}${RESET}`)
      if (!result.diff) return
      const lines = result.diff.unified.split('\n')
      const added = lines.filter((l) => l.startsWith('+')).length
      const removed = lines.filter((l) => l.startsWith('-')).length
      return screen.write(`    ${result.diff.path}  ${GREEN}+${added}${RESET} ${RED}−${removed}${RESET}`)
    }
    case 'request':
      endText()
      return renderRequest(screen, event.request.kind)
    case 'requestResolved':
      return screen.write(`  ${DIM}request closed${RESET}`)
    case 'turnFinished':
      endText()
      if (event.outcome.type === 'interrupted') screen.write(`  ${YELLOW}interrupted${RESET}`)
      if (event.outcome.type === 'failed') screen.write(`  ${RED}turn failed: ${firstLine(event.outcome.message)}${RESET}`)
      return
    case 'ended':
      endText()
      return screen.write(event.end.type === 'stopped' ? `${DIM}stopped${RESET}` : `${RED}agent exited: ${firstLine(event.end.message)}${RESET}`)
  }
}

function renderRequest(screen: Screen, kind: RequestKind): void {
  const hint = (text: string) => screen.write(`  ${DIM}${text}   (or answer in the app)${RESET}`)
  switch (kind.type) {
    case 'permission':
      screen.write(`${YELLOW}? Permission:${RESET} ${kind.tool} ${kind.summary}`)
      return hint('[y] allow  [n] deny, or type a reason to deny')
    case 'question':
      for (const question of kind.questions) {
        screen.write(`${YELLOW}?${RESET} ${question.text}`)
        question.options.forEach((o, i) => screen.write(`  ${i + 1}. ${o.label}${o.description ? ` ${DIM}— ${o.description}${RESET}` : ''}`))
      }
      return hint(kind.questions.length === 1 ? 'type a number or your own answer' : 'answer several questions in the app')
    case 'plan':
      screen.write(`${YELLOW}? Plan:${RESET}`)
      for (const line of kind.plan.split('\n')) screen.write(`  ${line}`)
      return hint('[y] approve, or type the changes you want')
  }
}

/** A line typed in the pane as the answer to an open request; undefined when it must be answered in the app. */
export function paneAnswer(kind: RequestKind, text: string): Answer | undefined {
  const t = text.trim()
  const yes = /^y(es)?$/i.test(t)
  switch (kind.type) {
    case 'permission':
      if (yes) return { type: 'allow' }
      return /^n(o)?$/i.test(t) ? { type: 'deny' } : { type: 'deny', reason: t }
    case 'plan':
      return yes ? { type: 'approvePlan' } : { type: 'requestChanges', feedback: t }
    case 'question': {
      // shortcut: one question, one choice in the pane; several questions or choices are answered in the app.
      const question = kind.questions.length === 1 ? kind.questions[0] : undefined
      if (!question) return undefined
      const option = /^\d+$/.test(t) ? question.options[Number(t) - 1] : undefined
      return { type: 'answers', answers: [option?.label ?? t] }
    }
  }
}
