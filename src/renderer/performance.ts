import type { Entry } from '../preload/api'
import { waitPattern } from '../core/command-policy'
import { isAppTool } from '../core/control-protocol'

export interface Timing {
  wall: number
  tools: number
  waiting: number
  model: number
  modelCalls: number
  toolCalls: number
  flagged: number
  errors: number
  active?: { at: number; tools: Set<string>; requests: Set<string> }
}

const empty: Timing = { wall: 0, tools: 0, waiting: 0, model: 0, modelCalls: 0, toolCalls: 0, flagged: 0, errors: 0 }

// Each interval counts once, even for parallel tools. Open user requests take priority.
export function elapsed(state: Timing, now: number): Timing {
  const { active } = state
  if (!active || now <= active.at) return state
  const ms = now - active.at
  return {
    ...state, wall: state.wall + ms,
    waiting: state.waiting + (active.requests.size ? ms : 0),
    tools: state.tools + (active.tools.size && !active.requests.size ? ms : 0),
    active: { ...active, at: now },
  }
}

export function trackTiming(previous: Timing | undefined, { at, event }: Entry): Timing | undefined {
  if (at === undefined) return previous
  if (event.type === 'turnStarted') return { ...(previous ?? empty), active: { at, tools: new Set(), requests: new Set() } }
  if (!previous?.active) return previous
  const { tools, requests } = previous.active
  switch (event.type) {
    case 'usage':
      return { ...previous, model: previous.model + Math.max(0, event.ms), modelCalls: previous.modelCalls + 1 }
    case 'toolCallStarted':
    case 'toolCallFinished': {
      const next = { ...elapsed(previous, at) }
      const open = new Set(tools)
      if (event.type === 'toolCallStarted') {
        const { id, name, inputJSON } = event.call
        open.add(id)
        next.toolCalls++
        if (name === 'Bash' || name === 'commandExecution' || name === 'run_command' || isAppTool(name, 'run_command')) {
          try {
            const input = JSON.parse(inputJSON)
            const command = input?.command ?? input?.CommandLine ?? input?.Arguments?.command
            if (typeof command === 'string' && waitPattern(command)) next.flagged++
          } catch { /* Older CLIs may omit structured input. */ }
        }
      } else {
        open.delete(event.id)
        if (event.result.isError) next.errors++
      }
      return { ...next, active: { ...next.active!, tools: open } }
    }
    case 'request':
    case 'requestResolved': {
      const next = { ...elapsed(previous, at) }
      const open = new Set(requests)
      if (event.type === 'request') open.add(event.request.id)
      else open.delete(event.id)
      return { ...next, active: { ...next.active!, requests: open } }
    }
    case 'turnFinished':
    case 'ended':
      return { ...elapsed(previous, at), active: undefined }
    default:
      return previous
  }
}
