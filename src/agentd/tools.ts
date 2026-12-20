import { isAbsolute } from 'node:path'
import { type DiscoveryHost, type DiscoveryOptions, TOOL_LABEL, TOOL_NAMES, ToolDiscovery, type ToolName, type ToolReport, setCurrentTools } from '../core/tools'

// agentd's side of tool discovery (I1): scans with your overrides from the store, makes the result the
// process's current tools (tmux, git, the adapters and the agents' PATH use it), and serves the UI requests.

/** What the UI protocol's `tools`, `rescanTools` and `setToolOverride` need. */
export interface ToolsHost {
  report(): ToolReport
  rescan(): Promise<ToolReport>
  setOverride(tool: ToolName, path: string | null): Promise<ToolReport>
}

export interface OverrideStore {
  toolOverrides(): Partial<Record<ToolName, string>>
  setToolOverride(tool: ToolName, path: string | null): void
}

export class AgentdTools implements ToolsHost {
  private readonly discovery: ToolDiscovery
  private latest?: ToolReport
  /** One scan at a time, in order: a re-scan and an override set together would otherwise race. */
  private queue: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly store: OverrideStore,
    private readonly host: DiscoveryHost,
    /** Told after every scan, e.g. to rebuild the adapters for the CLIs found now. */
    private readonly onScan: (report: ToolReport) => void = () => undefined,
    options: Omit<DiscoveryOptions, 'host' | 'overrides'> = {},
  ) {
    this.discovery = new ToolDiscovery({ ...options, host, overrides: () => store.toolOverrides() })
  }

  /** The first scan, at start. */
  start(): Promise<ToolReport> {
    return this.scan(false)
  }

  report(): ToolReport {
    if (!this.latest) throw new Error('HussHuss is still looking for its tools')
    return this.latest
  }

  rescan(): Promise<ToolReport> {
    return this.scan(true)
  }

  async setOverride(tool: ToolName, path: string | null): Promise<ToolReport> {
    if (!TOOL_NAMES.includes(tool)) throw new Error(`tool must be one of: ${TOOL_NAMES.join(', ')}`)
    if (path !== null) {
      path = String(path).trim().replace(/^~(?=\/|$)/, this.host.home)
      if (!isAbsolute(path)) throw new Error(`The path for ${TOOL_LABEL[tool]} must be absolute, like /opt/homebrew/bin/${tool}`)
      if (!this.host.isExecutable(path)) throw new Error(`${path} isn't an executable file, so it can't be used for ${TOOL_LABEL[tool]}`)
    }
    this.store.setToolOverride(tool, path)
    return this.scan(false)
  }

  private scan(refreshShell: boolean): Promise<ToolReport> {
    const next = this.queue.then(async () => {
      const report = await this.discovery.scan({ refreshShell })
      this.latest = report
      setCurrentTools(report)
      this.onScan(report)
      return report
    })
    this.queue = next.catch(() => undefined)
    return next
  }
}
