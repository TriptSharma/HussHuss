import type { AgentEvent, AgentSession, Answer, LaunchConfig, MessageID, UserRequest } from '../core/agent/interface'
import { waitUntil } from './helpers'

// Shared by the agent contract and other agent tests.

export const message = (text: string) => ({ text, author: 'user' as const })
export const isType =
  <T extends AgentEvent['type']>(type: T) =>
  (event: AgentEvent): event is Extract<AgentEvent, { type: T }> =>
    event.type === type

export function textOf(events: AgentEvent[]): string {
  return events.filter(isType('textDelta')).map((e) => e.text).join('')
}

export function messageIDs(events: AgentEvent[]): MessageID[] {
  return events.filter(isType('messageStarted')).map((e) => e.id)
}

export function configFor(dir: string): LaunchConfig {
  return { agentID: crypto.randomUUID(), name: 'contract', workingDirectory: dir, readOnly: false, agentToken: 'test-token' }
}

/** A running session with its events collected, plus helpers to wait for them. */
export class Running {
  readonly events: AgentEvent[] = []
  finished = false

  constructor(
    readonly session: AgentSession,
    readonly timeoutMs: number,
  ) {
    void (async () => {
      for await (const event of session.events) this.events.push(event)
      this.finished = true
    })()
  }

  /** The first event at index `from` or later that `match` accepts. */
  async waitFor<E extends AgentEvent>(what: string, match: (e: AgentEvent) => e is E, from?: number): Promise<E>
  async waitFor(what: string, match: (e: AgentEvent) => boolean, from?: number): Promise<AgentEvent>
  async waitFor(what: string, match: (e: AgentEvent) => boolean, from = 0): Promise<AgentEvent> {
    let found: AgentEvent | undefined
    await waitUntil(what, () => (found = this.events.slice(from).find(match)) !== undefined, this.timeoutMs)
    return found!
  }

  /** Sends `text`, answers requests with `answer`, and returns the events up to the end of the turn. */
  async turn(text: string, answer: (r: UserRequest) => Answer | undefined = () => undefined): Promise<AgentEvent[]> {
    const start = this.events.length
    await this.session.send(message(text))
    const answered = new Set<string>()
    await waitUntil(
      `turn for "${text.slice(0, 40)}"`,
      async () => {
        const events = this.events.slice(start)
        for (const { request } of events.filter(isType('request'))) {
          const reply = answer(request)
          if (reply && !answered.has(request.id)) {
            answered.add(request.id)
            await this.session.respond(request.id, reply)
          }
        }
        return events.some(isType('turnFinished'))
      },
      this.timeoutMs,
    )
    return this.events.slice(start)
  }
}
