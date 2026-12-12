import type { AgentInfo } from '../preload/api'

/** Agents in sidebar order: each sub-agent right under its parent, and each fork under the chat it was forked
 *  from (T32), with its depth for indenting. An agent whose parent or original is gone from the list shows at the top level. */
export function agentTree(agents: AgentInfo[]): { agent: AgentInfo; depth: number }[] {
  const ids = new Set(agents.map((a) => a.id))
  const rows: { agent: AgentInfo; depth: number }[] = []
  const under = (agent: AgentInfo) => [agent.forkedFrom, agent.parent].find((id) => id && ids.has(id))
  const add = (parent: string | undefined, depth: number) => {
    for (const agent of agents) {
      if (under(agent) !== parent) continue
      rows.push({ agent, depth })
      add(agent.id, depth + 1)
    }
  }
  add(undefined, 0)
  return rows
}

/** The main agent of the session `agent` is in: up through its parents still in the list. */
export function rootOf(agent: AgentInfo, byID: Map<string, AgentInfo>): AgentInfo {
  let root = agent
  while (root.parent && byID.has(root.parent)) root = byID.get(root.parent)!
  return root
}

/** The sidebar's conversations (T37): each session's main agent, with forks of a main agent under the chat they came from. */
export function conversations(agents: AgentInfo[]): { agent: AgentInfo; depth: number }[] {
  const byID = new Map(agents.map((a) => [a.id, a]))
  return agentTree(agents.filter((a) => rootOf(a, byID) === a))
}

/** The top pane's tree (T37): the session `agent` is in, its main agent first. */
export function sessionTree(agents: AgentInfo[], agent: AgentInfo): { agent: AgentInfo; depth: number }[] {
  const byID = new Map(agents.map((a) => [a.id, a]))
  const root = rootOf(agent, byID)
  return agentTree(agents.filter((a) => rootOf(a, byID) === root))
}

const RANK: Partial<Record<AgentInfo['status'], number>> = { waitingInput: 0, waitingPermission: 0, running: 1 }

/**
 * The quick switcher's list (T40): the agents whose name or title, or their session's main agent's, contains `query`.
 * Those waiting for you come first, then those at work, then the rest, each group in tree order.
 */
export function switcherMatches(agents: AgentInfo[], query: string): AgentInfo[] {
  const byID = new Map(agents.map((a) => [a.id, a]))
  const q = query.trim().toLowerCase()
  return agentTree(agents)
    .map((row) => row.agent)
    .filter((a) => !q || [a, rootOf(a, byID)].some((b) => (b.title ?? b.name).toLowerCase().includes(q)))
    .sort((a, b) => (RANK[a.status] ?? 2) - (RANK[b.status] ?? 2))
}
