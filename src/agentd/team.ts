// A session's team messages (T58), from its agents' stored events: who told whom what, for the board's team drawer and flow.
import type { RequestKind } from '../core/agent/interface'
import { isAppTool } from '../core/control-protocol'
import { type Entry, type TeamMessage, addSpent } from '../core/ui-protocol'

interface Member {
  id: string
  name: string
  parent?: string
}

const RESULT = /^Sub-agent "[^"]*" \(agent_id ([^)]+)\) finished:\n\n/
/** A system message can hold several results, joined while the agent was busy. */
const RESULTS = /\n\n(?=Sub-agent "[^"]*" \(agent_id [^)]+\) finished:\n\n)/
/** send_to_agent from an ancestor further up than the parent. */
const RELAYED = /(?:^|\n\n)From ([^:\n]+):\n\n/
/** wait_for_agent results that aren't the sub-agent's answer. */
const NOT_A_RESULT = / is still working after \d+ seconds\. |^\S+ hasn't started: /

const input = (json: string): Record<string, unknown> => {
  try {
    return JSON.parse(json) as Record<string, unknown>
  } catch {
    return {}
  }
}

export function teamLog(rows: { agent: string; at: number; entry: Omit<Entry, 'status'> }[], members: Member[]): TeamMessage[] {
  const byID = new Map(members.map((m) => [m.id, m]))
  const ancestor = (id: string, name: string) => {
    for (let m = byID.get(byID.get(id)?.parent ?? ''); m; m = byID.get(m.parent ?? '')) if (m.name === name) return m.id
  }
  const out: TeamMessage[] = []
  const tasked = new Set<string>()
  const calls = new Map<string, { tool: 'wait' | 'spawn'; agent?: string; task?: string }>()
  const asked = new Map<string, RequestKind>()
  /**
   * Each agent's latest message in: its model calls until the next one are that message's cost. Your answer to its request
   * continues that work, so it isn't one: Claude Code asks before the call that wanted the tool reports its usage.
   */
  const handling = new Map<string, TeamMessage>()
  const add = (message: TeamMessage) => {
    // wait_for_agent hands back a result the agent may already have had as a message.
    if (message.kind === 'result' && out.some((m) => m.kind === 'result' && m.from === message.from && m.to === message.to && m.text === message.text)) return
    out.push(message)
    if (byID.has(message.to) && message.kind !== 'answer') handling.set(message.to, message)
  }
  for (const { agent, at, entry } of rows) {
    const { event } = entry
    switch (event.type) {
      case 'userMessage': {
        const { text, author } = event.message
        if (author === 'user') add({ at, from: 'you', to: agent, kind: 'you', text })
        else if (author === 'parent') {
          const relayed = text.match(RELAYED)
          const from = (relayed && ancestor(agent, relayed[1]!)) || byID.get(agent)?.parent || 'husshuss'
          add({ at, from, to: agent, kind: tasked.has(agent) ? 'message' : 'task', text: relayed ? text.replace(RELAYED, relayed.index ? '\n\n' : '').trim() : text })
          tasked.add(agent)
        } else
          for (const part of text.split(RESULTS)) {
            const result = part.match(RESULT)
            add(result ? { at, from: result[1]!, to: agent, kind: 'result', text: part.slice(result[0].length) } : { at, from: 'husshuss', to: agent, kind: 'note', text: part })
          }
        break
      }
      case 'toolCallStarted': {
        const { call } = event
        if (isAppTool(call.name, 'wait_for_agent')) calls.set(`${agent}:${call.id}`, { tool: 'wait', agent: String(input(call.inputJSON).agent_id ?? '') })
        if (isAppTool(call.name, 'spawn_agent')) calls.set(`${agent}:${call.id}`, { tool: 'spawn', task: String(input(call.inputJSON).task ?? '') })
        break
      }
      case 'toolCallFinished': {
        const call = calls.get(`${agent}:${event.id}`)
        const { output, isError } = event.result
        if (!call || isError) break
        if (call.tool === 'wait' && call.agent && !NOT_A_RESULT.test(output)) add({ at, from: call.agent, to: agent, kind: 'result', text: output })
        const held = call.tool === 'spawn' && output.match(/^Held sub-agent "([^"]*)" with agent_id ([\w-]+)/)
        if (held) add({ at, from: agent, to: held[2]!, toName: held[1], kind: 'held', text: call.task ?? '' })
        break
      }
      case 'usage': {
        const message = handling.get(agent)
        if (message) message.spent = addSpent(message.spent, { ...event.usage, calls: 1, ms: event.ms })
        break
      }
      case 'request':
        asked.set(`${agent}:${event.request.id}`, event.request.kind)
        add({ at, from: agent, to: 'you', kind: 'asks', text: '', request: event.request.kind })
        break
      case 'requestResolved': {
        const request = asked.get(`${agent}:${event.id}`)
        if (request && entry.answer) add({ at, from: 'you', to: agent, kind: 'answer', text: '', request, answer: entry.answer })
        break
      }
    }
  }
  return out
}
