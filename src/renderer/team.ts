// The team's messages (T58) as the board's drawer (C2) and the flow (C3) show them.
import { useEffect, useState } from 'react'
import type { AgentInfo, TeamMessage } from '../preload/api'
import { answerSummary, requestTitle } from './transcript'

/** The session's team messages, fetched again when the agents change and every few seconds, since a message changes no status. */
export function useTeam(root: string | undefined, agents: AgentInfo[]): TeamMessage[] {
  const [log, setLog] = useState<TeamMessage[]>([])
  useEffect(() => {
    if (!root) return void setLog([])
    let live = true
    // An agent that's gone has no team to show; the drawer keeps what it had.
    const load = () => void window.husshuss.team(root).then((found) => live && setLog(found), () => undefined)
    load()
    const timer = setInterval(load, 3000)
    return () => ((live = false), clearInterval(timer))
  }, [root, agents])
  return log
}

/** Held sub-agents' names, by the id they will have once they start. */
export const heldNames = (log: TeamMessage[]): Map<string, string> => new Map(log.flatMap((m) => (m.toName ? [[m.to, m.toName] as const] : [])))

/** The drawer's rows: an answered request carries its answer, so the two read as one row. */
export function foldAnswers(log: TeamMessage[]): TeamMessage[] {
  const rows: TeamMessage[] = []
  const open = new Map<string, TeamMessage[]>()
  for (const m of log) {
    const asked = m.kind === 'answer' && open.get(m.to)?.find((q) => teamText(q) === requestTitle(m.request!))
    if (asked) {
      open.set(m.to, open.get(m.to)!.filter((q) => q !== asked))
      rows[rows.indexOf(asked)] = { ...asked, answer: m.answer }
      continue
    }
    if (m.kind === 'asks') open.set(m.from, [...(open.get(m.from) ?? []), m])
    rows.push(m)
  }
  return rows
}

/** Who a message's end is: You, HussHuss, or an agent by name. */
export function who(id: string, byID: Map<string, AgentInfo>, held: Map<string, string>): string {
  if (id === 'you') return 'You'
  if (id === 'husshuss') return 'HussHuss'
  return byID.get(id)?.name ?? held.get(id) ?? 'an agent'
}

/** A message's words: a request's title, or how you answered it. */
export function teamText(m: TeamMessage): string {
  if (m.kind === 'asks' && m.request) return m.answer ? `${requestTitle(m.request)} — ${answerSummary(m.request, m.answer)}` : requestTitle(m.request)
  if (m.kind === 'answer' && m.request) return answerSummary(m.request, m.answer)
  return m.text
}

/** The tag a message carries, and its colour. Your first message to the main agent is its task. */
export function tag(m: TeamMessage, root: string, first: boolean): { word: string; tone: string } {
  switch (m.kind) {
    case 'you':
      return { word: m.to !== root ? 'direct' : first ? 'your task' : 'you', tone: 'you' }
    case 'asks':
      return { word: m.answer ? 'you answered' : 'asks you', tone: 'you' }
    case 'answer':
      return { word: 'your answer', tone: 'you' }
    case 'note':
      return { word: 'app note', tone: 'note' }
    default:
      return { word: m.kind, tone: m.kind }
  }
}

const pair = (m: TeamMessage) => [m.from, m.to].sort().join('|')
const agentsOnly = (m: TeamMessage) => ![m.from, m.to].some((end) => end === 'you' || end === 'husshuss')

/** The filters over a team's messages: all of them, yours, each pair of agents that talked, and HussHuss's notes. */
export function filters(log: TeamMessage[]): { id: string; count: number }[] {
  const pairs = new Map<string, number>()
  for (const m of log.filter(agentsOnly)) pairs.set(pair(m), (pairs.get(pair(m)) ?? 0) + 1)
  return [
    { id: 'all', count: log.length },
    { id: 'you', count: log.filter((m) => matches('you', m)).length },
    ...[...pairs].map(([id, count]) => ({ id, count })),
    { id: 'husshuss', count: log.filter((m) => matches('husshuss', m)).length },
  ].filter((f) => f.count > 0)
}

export function matches(filter: string, m: TeamMessage): boolean {
  if (filter === 'all') return true
  if (filter === 'you' || filter === 'husshuss') return m.from === filter || m.to === filter
  return agentsOnly(m) && pair(m) === filter
}

/** The latest message to or from `agent`, for its card on the board: requests and answers are on the card already. */
export function lastWord(log: TeamMessage[], agent: string): { dir: 'from' | 'to'; other: string; text: string } | undefined {
  const m = log.findLast((m) => (m.from === agent || m.to === agent) && m.kind !== 'asks' && m.kind !== 'answer')
  if (!m) return undefined
  return m.to === agent ? { dir: 'from', other: m.from, text: m.text } : { dir: 'to', other: m.to, text: m.text }
}

/** Messages between `agent` and others, for the counts in the drawer's team. */
export const talks = (log: TeamMessage[], a: string, b: string): number => log.filter((m) => (m.from === a && m.to === b) || (m.from === b && m.to === a)).length

export const clock = (at: number): string => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
