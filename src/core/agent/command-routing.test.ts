import { expect, it, vi } from 'vitest'
import { toolsFor } from '../control-protocol'
import { AgyAdapter } from './agy/adapter'
import { ClaudeCodeAdapter } from './claude/adapter'
import { CodexAdapter } from './codex/adapter'
import { type RunnerOptions, startRunner } from './runner-link'

vi.mock('./runner-link', () => ({ startRunner: vi.fn() }))

it('removes native shell tools only with a writable HussHuss command route', async () => {
  const runner = { script: 'runner' } as RunnerOptions
  const config = { agentID: 'id', agentToken: 'token', name: 'worker', instructions: 'Keep answers short.', workingDirectory: '/tmp', readOnly: false }
  for (const mcp of [undefined, { script: 'shim', socket: 'control' }]) {
    const claude = new ClaudeCodeAdapter({ ...runner, mcp, claude: 'claude' })
    const codex = new CodexAdapter({ ...runner, mcp, codex: 'codex', home: undefined })
    const agy = new AgyAdapter({ ...runner, mcp, agy: 'agy', home: '/tmp' })
    for (const adapter of [claude, codex, agy]) expect(adapter.managedCommands).toBe(true)
    await claude.launch(config)
    const args = vi.mocked(startRunner).mock.lastCall![4]
    expect(args.includes('Bash')).toBe(!!mcp)
    if (mcp) expect(args.slice(args.indexOf('--disallowedTools') + 1, args.indexOf('--mcp-config'))).toContain('Bash')
    await codex.launch(config)
    const instructions = mcp ? expect.stringContaining('tools.mcp__husshuss__run_command') : config.instructions
    expect(vi.mocked(startRunner).mock.lastCall![6]).toMatchObject({ params: { developerInstructions: instructions } })
    expect(vi.mocked(startRunner).mock.lastCall![6]).toMatchObject({ params: { developerInstructions: expect.stringContaining(config.instructions) } })
    const flags = vi.mocked(startRunner).mock.lastCall![4].join(' ')
    expect(flags.includes('--disable shell_tool')).toBe(!!mcp)
    expect(flags.includes('--disable unified_exec')).toBe(!!mcp)
    await codex.launch({ ...config, readOnly: true })
    expect(vi.mocked(startRunner).mock.lastCall![6]).toMatchObject({ params: { developerInstructions: config.instructions } })
    expect(vi.mocked(startRunner).mock.lastCall![4]).not.toContain('shell_tool')
  }
})

it('preloads only run_command in Claude when commands are available', () => {
  const eager = { _meta: { 'anthropic/alwaysLoad': true } }
  expect(toolsFor([], true).filter(tool => '_meta' in tool)).toEqual([expect.objectContaining({ name: 'run_command', ...eager })])
  expect(toolsFor([], false)).not.toContainEqual(expect.objectContaining({ name: 'run_command' }))
})
