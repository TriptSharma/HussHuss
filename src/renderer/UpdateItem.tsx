import { useEffect, useState } from 'react'
import type { AgentCli, UpdateState } from '../preload/api'

const CLI_NAMES: Record<AgentCli, string> = { claude: 'Claude Code', codex: 'Codex', agy: 'Antigravity' }

/**
 * The updater's item (I5), at the foot of the sidebar and in the board's bar: shows only when there's something to say. Its menu does the rest.
 * Agent CLI updates are listed there too; choosing one calls `updateCli`, which opens the setup screen running its update.
 */
export function UpdateItem({ updateCli }: { updateCli?: (cli: AgentCli) => void }) {
  const [update, setUpdate] = useState<UpdateState>({ status: { state: 'idle' } })
  useEffect(() => window.husshuss.onUpdate(setUpdate), [])
  const { status, finishing } = update
  const cli = updateCli ? (update.cli ?? []) : []
  const menu = async () => {
    const app =
      status.state === 'available'
        ? [{ id: 'install', label: `Install ${status.version} and Restart` }, { id: 'notes', label: 'Release Notes' }]
        : status.state === 'failed'
          ? [{ id: 'install', label: 'Try Again' }, ...(status.notesUrl ? [{ id: 'notes', label: 'Release Notes' }] : []), null, { id: 'dismiss', label: 'Dismiss' }]
          : []
    const clis = cli.map((u) => ({ id: `cli:${u.cli}`, label: `Update ${CLI_NAMES[u.cli]} to ${u.latest}…` }))
    const items = [...app, ...(app.length && clis.length ? [null] : []), ...clis]
    if (!items.length) return
    const chosen = await window.husshuss.menu(items)
    if (chosen === 'install' || chosen === 'notes' || chosen === 'dismiss') await window.husshuss.update(chosen)
    const picked = cli.find((u) => chosen === `cli:${u.cli}`)
    if (picked) updateCli?.(picked.cli)
  }
  // After an update whose runners can't talk to the old agentd: it takes over once the old agents stop.
  if (finishing !== undefined && status.state === 'idle')
    return (
      <span className="side-update" title="The old version's background helper still runs these agents. New chats start once they've stopped.">
        Update finishes when {finishing} agent{finishing === 1 ? '' : 's'} stop
      </span>
    )
  const label =
    status.state === 'available'
      ? `Update available: ${status.current} → ${status.version}`
      : status.state === 'downloading'
        ? `Downloading ${status.version}${status.percent === undefined ? '…' : ` ${status.percent}%`}`
        : status.state === 'installing'
          ? `Installing ${status.version}…`
          : status.state === 'failed'
            ? 'Update failed'
            : cli.length === 1
              ? `${CLI_NAMES[cli[0]!.cli]} update: ${cli[0]!.current} → ${cli[0]!.latest}`
              : cli.length
                ? `${cli.length} CLI updates available`
                : undefined
  if (!label) return null
  const clickable = status.state === 'available' || status.state === 'failed' || (status.state === 'idle' && cli.length > 0)
  return (
    <button type="button" className="side-update" disabled={!clickable} title={status.state === 'failed' ? status.message : undefined} onClick={() => void menu()}>
      {status.state === 'failed' && <span className="dot failed" aria-hidden />}
      {label}
    </button>
  )
}
