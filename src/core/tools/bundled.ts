import { dirname, join } from 'node:path'
import { nodeHost } from './host'
import { type DiscoveryHost, type Platform, platformFor } from './platform'
import type { ToolName } from './types'

// Tools shipped inside the packaged app (I3): `<resources>/bin/<tool>` (`tool.exe` on Windows), with the
// terminfo folder they need beside it in `<resources>/terminfo`. Today only tmux, built for macOS by
// scripts/build-tmux.sh; a Linux build would put its binary in the same place (docs/PLATFORMS.md §6).

/** A tool bundled with the app, or undefined when there's none, as under `npm run dev`. */
export function bundledTool(tool: ToolName, resources: string, platform: Platform = platformFor(), host: DiscoveryHost = nodeHost()): string | undefined {
  const path = join(resources, 'bin', platform.executableName(tool))
  return host.isExecutable(path) ? path : undefined
}

/** The terminfo folder shipped beside a bundled tool, `<resources>/terminfo`, or undefined when there's none. */
export function bundledTerminfo(executable: string, host: DiscoveryHost = nodeHost()): string | undefined {
  const folder = join(dirname(dirname(executable)), 'terminfo')
  return host.listDir(folder).length > 0 ? folder : undefined
}
