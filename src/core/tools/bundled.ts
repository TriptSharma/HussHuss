import { dirname, join } from 'node:path'
import { nodeHost } from './host'
import { type DiscoveryHost, type Platform, platformFor } from './platform'
import type { ToolName } from './types'

// Tools shipped inside the packaged app (I3): `<resources>/bin/<tool>` (`tool.exe` on Windows), with the
// terminfo they need beside it in `<resources>/terminfo` and `<resources>/terminfo-extended`. Today only tmux, built for macOS by
// scripts/build-tmux.sh; a Linux build would put its binary in the same place (docs/PLATFORMS.md §6).

/** A tool bundled with the app, or undefined when there's none, as under `npm run dev`. */
export function bundledTool(tool: ToolName, resources: string, platform: Platform = platformFor(), host: DiscoveryHost = nodeHost()): string | undefined {
  const path = join(resources, 'bin', platform.executableName(tool))
  return host.isExecutable(path) ? path : undefined
}

/**
 * TERMINFO_DIRS for a bundled tool, or undefined when none is shipped beside it: `<resources>/terminfo`
 * (classic format, every ncurses reads it) before the system's folder (the empty entry), and
 * `<resources>/terminfo-extended` (ncurses 6's format, for entries too big for the classic one) after it,
 * so those are used only where the system has none (scripts/build-tmux.sh).
 */
export function bundledTerminfoDirs(executable: string, host: DiscoveryHost = nodeHost()): string | undefined {
  const resources = dirname(dirname(executable))
  const [first, last] = ['terminfo', 'terminfo-extended'].map((name) => join(resources, name)).map((folder) => (host.listDir(folder).length > 0 ? folder : undefined))
  if (!first && !last) return undefined
  return [...(first ? [first] : []), '', ...(last ? [last] : [])].join(':')
}
