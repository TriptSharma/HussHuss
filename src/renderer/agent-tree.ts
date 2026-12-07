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
