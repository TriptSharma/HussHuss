import type { ModelChoice } from '../core/agent/interface'
import type { AgentInfo, CliModels } from '../preload/api'

// What the model picker shows and picks (T69), apart from the page.

/** The chat's model and effort: what you picked last, or its CLI's defaults. `model` is undefined when its CLI doesn't list it now. */
export function current(clis: CliModels[], agent: Pick<AgentInfo, 'kind' | 'model' | 'effort' | 'next'>): { kind: AgentInfo['kind']; id?: string; model?: ModelChoice; effort?: string } {
  const { kind, model: id, effort } = agent.next ?? agent
  const models = clis.find((cli) => cli.kind === kind)?.models ?? []
  const model = id ? models.find((m) => m.id === id) : models.find((m) => m.isDefault)
  return { kind, id: model?.id ?? id, model, effort: effort ?? model?.defaultEffort }
}

/** The effort a newly picked model starts with: the one you chose, if it takes it, or else its default. */
export function effortFor(to: ModelChoice, from?: ModelChoice, effort?: string): string | undefined {
  const chosen = effort !== from?.defaultEffort
  return chosen && effort && to.efforts.includes(effort) ? effort : to.defaultEffort
}
