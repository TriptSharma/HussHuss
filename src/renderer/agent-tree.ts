import type { AgentInfo } from '../preload/api'

/** Agents in sidebar order: each sub-agent right under its parent, with its depth for indenting.
 *  An agent whose parent is gone from the list shows at the top level. */
export function agentTree(agents: AgentInfo[]): { agent: AgentInfo; depth: number }[] {
  const ids = new Set(agents.map((a) => a.id))
  const rows: { agent: AgentInfo; depth: number }[] = []
  const add = (parent: string | undefined, depth: number) => {
    for (const agent of agents) {
      if ((agent.parent && ids.has(agent.parent) ? agent.parent : undefined) !== parent) continue
      rows.push({ agent, depth })
      add(agent.id, depth + 1)
    }
  }
  add(undefined, 0)
  return rows
}
