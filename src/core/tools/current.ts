import { join } from 'node:path'
import { nodeHost } from './host'
import { platformFor } from './platform'
import type { ToolName, ToolReport } from './types'

// The tools this process found, for code that runs them: tmux, git, the adapters, and the PATH they get.
// agentd sets it after each scan. Until then (and in the window process and tests) it falls back to a quick
// search of the known and system folders, without the login shell.

let current: ToolReport | undefined
let fallback: string[] | undefined

export function setCurrentTools(report: ToolReport | undefined): void {
  current = report
}

export function currentTools(): ToolReport | undefined {
  return current
}

/** Known and system folders, listed once: cleanEnvironment() asks for them on every tmux call. */
function fallbackDirs(): string[] {
  const platform = platformFor()
  return (fallback ??= [...new Set([...platform.knownDirs(nodeHost()), ...platform.systemDirs()])])
}

/** The PATH for tmux, its panes, git and the agents. */
export function toolSearchPath(): string {
  return current ? current.agentPath : fallbackDirs().join(platformFor().pathDelimiter)
}

/** The tool's executable, or undefined when it isn't installed. */
export function locateTool(tool: ToolName): string | undefined {
  if (current) return current.tools[tool].path ?? undefined
  const platform = platformFor()
  const host = nodeHost()
  for (const dir of fallbackDirs()) {
    const path = join(dir, platform.executableName(tool))
    if (host.isExecutable(path)) return path
  }
  return undefined
}

/** What to run for the tool: its path, or its bare name when it wasn't found (so the error names it). */
export function toolCommand(tool: ToolName): string {
  return locateTool(tool) ?? tool
}

/** A clear error for a tool that isn't there: it names the tool and where HussHuss looked. */
export function missingToolError(tool: ToolName): Error {
  return new Error(current?.tools[tool].error ?? `${tool} isn't installed, or HussHuss can't find it. Looked in ${toolSearchPath().split(platformFor().pathDelimiter).join(', ')}.`)
}
