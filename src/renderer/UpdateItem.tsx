import { useEffect, useState } from 'react'
import type { UpdateState } from '../preload/api'

/** The updater's item (I5), at the foot of the sidebar and in the board's bar: shows only when there's something to say. Its menu does the rest. */
export function UpdateItem() {
  const [update, setUpdate] = useState<UpdateState>({ status: { state: 'idle' } })
  useEffect(() => window.husshuss.onUpdate(setUpdate), [])
  const { status, finishing } = update
  const menu = async () => {
    const items =
      status.state === 'available'
        ? [{ id: 'install', label: `Install ${status.version} and Restart` }, { id: 'notes', label: 'Release Notes' }]
        : status.state === 'failed'
          ? [{ id: 'install', label: 'Try Again' }, ...(status.notesUrl ? [{ id: 'notes', label: 'Release Notes' }] : []), null, { id: 'dismiss', label: 'Dismiss' }]
          : []
    if (!items.length) return
    const chosen = await window.husshuss.menu(items)
    if (chosen === 'install' || chosen === 'notes' || chosen === 'dismiss') await window.husshuss.update(chosen)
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
            : undefined
  if (!label) return null
  const clickable = status.state === 'available' || status.state === 'failed'
  return (
    <button type="button" className="side-update" disabled={!clickable} title={status.state === 'failed' ? status.message : undefined} onClick={() => void menu()}>
      {status.state === 'failed' && <span className="dot failed" aria-hidden />}
      {label}
    </button>
  )
}
