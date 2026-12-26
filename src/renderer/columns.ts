import type { AgentInfo, TaskInfo } from '../preload/api'
import { rootOf } from './agent-tree'

export type Column = 'needsYou' | 'working' | 'review' | 'finished'

/** A main chat's name: its title, from your first message, or else its agent's name. */
export const chatTitle = (agent: AgentInfo): string => agent.title ?? agent.name

/** A writer has its own branch, or had one until its merge or discard removed it. */
export const isWriter = (agent: AgentInfo): boolean => !!(agent.branch || agent.removed)

/** The project's folder name, or `Other` for a chat started outside one. */
export const projectName = (agent: AgentInfo): string => agent.project?.split('/').filter(Boolean).at(-1) ?? 'Other'

/** Status in words (T58): a main chat that finished its turn is waiting for your next message. */
export function statusWord(agent: AgentInfo, main: boolean): string {
  if (agent.providerIssue || agent.requests?.length) return 'Needs you'
  switch (agent.status) {
    case 'idle':
      return main ? 'Your turn' : 'Idle'
    case 'running':
      return 'Working'
    case 'waitingInput':
    case 'waitingPermission':
      return 'Needs you'
    case 'done':
      return 'Ended'
    case 'failed':
      return 'Failed'
  }
}

/** An agent's state as a chip (T58): `tone` colours it. A request comes first, then a merge waiting for review. */
export function badge(agent: AgentInfo, main = false): { word: string; tone: string } {
  if (agent.providerIssue || agent.requests?.length) return { word: 'Needs you', tone: 'waitingInput' }
  if (agent.pendingMerge) return { word: 'Ready to merge', tone: 'review' }
  return { word: statusWord(agent, main), tone: agent.status }
}

const TASK_WORD: Record<TaskInfo['status'], string> = { todo: 'To do', inProgress: 'In progress', done: 'Done', failed: 'Failed' }

/** A task's state in words: one still to do that waits for an unfinished task is Waiting. */
export function taskWord(task: TaskInfo, tasks: TaskInfo[]): string {
  const waits = task.status === 'todo' && task.blockedBy.some((id) => tasks.find((t) => t.id === id)?.status !== 'done')
  return waits ? 'Waiting' : TASK_WORD[task.status]
}

/**
 * A task list as its plan's steps (T64): step 1 holds tasks that need no other, and each later task comes one step
 * after the last of the tasks it's blocked by. Tasks in a step can run at the same time. Listed in order, by step.
 */
export function taskSteps(tasks: TaskInfo[]): { step: number; task: TaskInfo }[] {
  const byID = new Map(tasks.map((t) => [t.id, t]))
  const steps = new Map<string, number>()
  const stepOf = (task: TaskInfo, seen: Set<string>): number => {
    const known = steps.get(task.id)
    if (known) return known
    if (seen.has(task.id)) return 0 // a cycle: the list allows it, so it must not hang the app
    seen.add(task.id)
    const inputs = task.blockedBy.flatMap((id) => (byID.has(id) ? [stepOf(byID.get(id)!, seen)] : []))
    const step = 1 + Math.max(0, ...inputs)
    steps.set(task.id, step)
    return step
  }
  return tasks.map((task) => ({ step: stepOf(task, new Set()), task })).sort((a, b) => a.step - b.step)
}

/**
 * The board's columns (T58). Any agent with an open request needs you, one whose merge waits for review
 * is ready to merge, one at work is working. Only main chats (and forks) are listed as finished: a
 * finished sub-agent is part of its session's card. Newest first, except requests, oldest first.
 */
export function board(agents: AgentInfo[]): Record<Column, AgentInfo[]> {
  const byID = new Map(agents.map((a) => [a.id, a]))
  const columns: Record<Column, AgentInfo[]> = { needsYou: [], working: [], review: [], finished: [] }
  for (const agent of [...agents].reverse()) {
    if (agent.providerIssue || agent.requests?.length) columns.needsYou.push(agent)
    else if (agent.pendingMerge) columns.review.push(agent)
    else if (agent.status === 'running' || agent.status === 'waitingInput' || agent.status === 'waitingPermission') columns.working.push(agent)
    else if (rootOf(agent, byID) === agent) columns.finished.push(agent)
  }
  const since = (a: AgentInfo) => Math.min(a.providerIssue?.since ?? Infinity, ...(a.requests ?? []).map((r) => r.since))
  columns.needsYou.sort((a, b) => since(a) - since(b))
  return columns
}

/** The session's sub-agents under a main chat, and how many are at work. */
export function crew(agent: AgentInfo, agents: AgentInfo[]): { total: number; working: number } {
  const byID = new Map(agents.map((a) => [a.id, a]))
  const under = agents.filter((a) => a !== agent && a.parent && rootOf(a, byID) === agent)
  return { total: under.length, working: under.filter((a) => a.status === 'running').length }
}

/** Main chats grouped by project, for the sidebar (T58), projects in order of their newest chat. */
export function byProject<T extends { agent: AgentInfo }>(rows: T[]): { project: string; rows: T[] }[] {
  const groups = new Map<string, T[]>()
  for (const row of rows) {
    const name = projectName(row.agent)
    groups.set(name, [...(groups.get(name) ?? []), row])
  }
  return [...groups].map(([project, rows]) => ({ project, rows }))
}
