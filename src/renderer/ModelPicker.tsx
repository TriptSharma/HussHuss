import type { AgentKind } from '../core/agent/interface'
import type { AgentInfo, CliModels } from '../preload/api'
import { current, effortFor } from './models'

const title = (effort: string) => effort[0]!.toUpperCase() + effort.slice(1)

/** The chat's model and effort, under the message box (T69). `clis` is undefined until the CLIs have answered. */
export function ModelPicker({ agent, clis, kindLabel, turnRunning, fail }: { agent: AgentInfo; clis?: CliModels[]; kindLabel: Record<AgentKind, string>; turnRunning: boolean; fail: (error: unknown) => void }) {
  const offered = (clis ?? []).filter((cli) => cli.kind !== 'fake' || agent.kind === 'fake')
  const { kind, id, model, effort } = current(offered, agent)
  const pick = (to: AgentKind, name: string, level?: string) => void window.husshuss.setModel(agent.id, to, name, level).catch(fail)
  const value = (cli: AgentKind, name = '') => `${cli} ${name}`
  return (
    <div className="model-picker">
      <select
        aria-label="Model"
        title={model?.note}
        value={value(kind, id)}
        disabled={offered.length === 0}
        onChange={(event) => {
          const cli = offered.find((c) => event.target.value.startsWith(`${c.kind} `))
          const to = cli?.models.find((m) => value(cli.kind, m.id) === event.target.value)
          if (cli && to) pick(cli.kind, to.id, effortFor(to, model, effort))
        }}
      >
        {!model && (
          <option value={value(kind, id)} disabled>
            {id ?? (clis ? (offered.length ? kindLabel[kind] : 'No signed-in CLI') : 'Loading models…')}
          </option>
        )}
        {offered.map((cli) => (
          <optgroup key={cli.kind} label={cli.label}>
            {cli.models.map((m) => (
              <option key={m.id} value={value(cli.kind, m.id)} title={m.note}>
                {m.label + (m.isDefault ? ' (default)' : '')}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
      {model && model.efforts.length > 0 && (
        <label>
          Effort{' '}
          <select value={effort ?? ''} onChange={(event) => pick(kind, model.id, event.target.value || undefined)}>
            {!model.defaultEffort && <option value="">Default</option>}
            {model.efforts.map((level) => (
              <option key={level} value={level}>
                {title(level) + (level === model.defaultEffort ? ' (default)' : '')}
              </option>
            ))}
          </select>
        </label>
      )}
      {agent.next && (
        <span>
          {kindLabel[agent.next.kind]} takes over at your next message{turnRunning ? ' after this turn' : ''}, with this chat’s history.
        </span>
      )}
    </div>
  )
}
