import { expect, it, vi } from 'vitest'
import { ClaudeCodeAdapter } from './claude/adapter'
import { CodexAdapter } from './codex/adapter'
import { type RunnerOptions, startRunner } from './runner-link'

vi.mock('./runner-link', () => ({ startRunner: vi.fn() }))

it('removes native shell tools only with a writable HussHuss command route', async () => {
  const runner = { script: 'runner' } as RunnerOptions
  const config = { agentID: 'id', agentToken: 'token', name: 'worker', workingDirectory: '/tmp', readOnly: false }
  for (const mcp of [undefined, { script: 'shim', socket: 'control' }]) {
    const claude = new ClaudeCodeAdapter({ ...runner, mcp, claude: 'claude' })
    const codex = new CodexAdapter({ ...runner, mcp, codex: 'codex', home: undefined })
    await claude.launch(config)
    const args = vi.mocked(startRunner).mock.lastCall![4]
    expect(args.includes('Bash')).toBe(!!mcp)
    if (mcp) expect(args.slice(args.indexOf('--disallowedTools') + 1, args.indexOf('--mcp-config'))).toContain('Bash')
    await codex.launch(config)
    const flags = vi.mocked(startRunner).mock.lastCall![4].join(' ')
    expect(flags.includes('--disable shell_tool')).toBe(!!mcp)
    expect(flags.includes('--disable unified_exec')).toBe(!!mcp)
    await codex.launch({ ...config, readOnly: true })
    expect(vi.mocked(startRunner).mock.lastCall![4]).not.toContain('shell_tool')
  }
})
