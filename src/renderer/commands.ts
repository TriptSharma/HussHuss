import type { AgentInfo, MenuChoice } from '../preload/api'
import type { Item } from './transcript'

// The chat's less frequent actions, and where ⌘D forks (T41).

/** The title bar's More menu: a native pop-up instead of a row of buttons. */
export function chatMenu(agent: AgentInfo, allowed: string[] = [], showCalls = false): (MenuChoice | null)[] {
  const items: (MenuChoice | null)[] = []
  if (agent.sessionBranch) items.push({ id: 'merge', label: 'Merge Session Branch' })
  items.push({ id: 'review', label: 'Review Merges', checked: agent.review === true })
  // The general tool toggle leaves the explicit sandboxed shell grant unchanged.
  const all = allowed.includes('*')
  const other = allowed.filter(tool => tool !== 'run_command')
  items.push({ id: 'ask', label: all || !other.length ? 'Ask Before Tools Run' : `Ask Before Tools Run, Except ${other.join(', ')}`, checked: !all })
  if (allowed.includes('run_command')) items.push({ id: 'askShell', label: 'Revoke Session Shell Approval' })
  if (!agent.parent) items.push({ id: 'project', label: 'Project Settings…' })
  if (agent.branch) items.push({ id: 'discard', label: 'Discard Branch…' })
  if (agent.attachCommand) items.push(null, { id: 'copy', label: 'Copy Attach Command' })
  // Behind a flag for now (T61): each turn's token line opens a table of its model calls.
  items.push(null, { id: 'calls', label: 'Show Model Calls', checked: showCalls })
  return items
}

type TextItem = Extract<Item, { kind: 'text' }>

/**
 * Where Fork from Last Reply cuts the chat: the agent's last finished reply that `blocked` allows, or, when none is,
 * why the last one can't be forked.
 */
export function lastReply(items: Item[], blocked: (item: TextItem) => string | undefined): { at: TextItem } | { why: string } {
  let why: string | undefined
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!
    if (item.kind !== 'text' || item.open) continue
    const reason = blocked(item)
    if (!reason) return { at: item }
    why ??= reason
  }
  return { why: why ?? 'There is no finished reply to fork from yet.' }
}
