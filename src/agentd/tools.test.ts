import { afterEach, describe, expect, it } from 'vitest'
import { type DiscoveryHost, SHELL_PATH_SCRIPT, currentTools, locateTool, platformFor, setCurrentTools, toolSearchPath } from '../core/tools'
import { Store } from './store'
import { AgentdTools } from './tools'

const HOME = '/Users/me'

function fakeHost(executables: string[]): DiscoveryHost {
  return {
    home: HOME,
    env: { HOME, SHELL: '/bin/zsh' },
    isExecutable: (path) => executables.includes(path),
    listDir: () => [],
    readFile: () => undefined,
    run: async (_command, args) =>
      args.includes(SHELL_PATH_SCRIPT) ? { stdout: '__HUSSHUSS_PATH_START__/opt/homebrew/bin:/usr/bin__HUSSHUSS_PATH_END__', code: 0, timedOut: false } : { stdout: '', code: 1, timedOut: false },
  }
}

describe('AgentdTools', () => {
  afterEach(() => setCurrentTools(undefined))

  it('sets and clears an override, stored in the store, and makes each scan current', async () => {
    const store = Store.open(':memory:')
    const scans: string[] = []
    const tools = new AgentdTools(store, fakeHost(['/opt/homebrew/bin/codex', `${HOME}/bin/codex`]), (report) => scans.push(String(report.tools.codex.path)), { platform: platformFor('darwin') })
    expect((await tools.start()).tools.codex).toMatchObject({ path: '/opt/homebrew/bin/codex', source: 'shell' })
    expect(currentTools()).toBe(tools.report())
    expect(locateTool('codex')).toBe('/opt/homebrew/bin/codex')

    const set = await tools.setOverride('codex', '~/bin/codex')
    expect(set.tools.codex).toMatchObject({ path: `${HOME}/bin/codex`, source: 'override', override: `${HOME}/bin/codex` })
    expect(store.toolOverrides()).toEqual({ codex: `${HOME}/bin/codex` })
    expect(toolSearchPath().split(':')[0]).toBe(`${HOME}/bin`)

    const cleared = await tools.setOverride('codex', null)
    expect(cleared.tools.codex).toMatchObject({ path: '/opt/homebrew/bin/codex', source: 'shell' })
    expect(cleared.tools.codex.override).toBeUndefined()
    expect(store.toolOverrides()).toEqual({})
    expect(scans).toEqual(['/opt/homebrew/bin/codex', `${HOME}/bin/codex`, '/opt/homebrew/bin/codex'])
    store.close()
  })

  it('refuses a path that is relative or not an executable file, and changes nothing', async () => {
    const store = Store.open(':memory:')
    const tools = new AgentdTools(store, fakeHost([]), undefined, { platform: platformFor('darwin') })
    await tools.start()
    await expect(tools.setOverride('claude', 'bin/claude')).rejects.toThrow('must be absolute')
    await expect(tools.setOverride('claude', '/nope/claude')).rejects.toThrow("/nope/claude isn't an executable file, so it can't be used for Claude Code (claude)")
    await expect(tools.setOverride('node' as never, '/x')).rejects.toThrow('tool must be one of')
    expect(store.toolOverrides()).toEqual({})
    expect(tools.report().tools.claude.error).toMatch(/^Claude Code \(claude\) isn't installed, or HussHuss can't find it\. Looked in \/opt\/homebrew\/bin, \/usr\/bin, /)
    store.close()
  })

  it('keeps overrides across a reopen of the store', async () => {
    const { tempDir } = await import('../test/helpers')
    const dir = await tempDir('tools store')
    const path = `${dir.path}/husshuss.db`
    const store = Store.open(path)
    store.setToolOverride('tmux', '/a/tmux')
    store.setToolOverride('tmux', '/b/tmux')
    store.setToolOverride('git', '/c/git')
    store.close()
    const reopened = Store.open(path)
    expect(reopened.toolOverrides()).toEqual({ tmux: '/b/tmux', git: '/c/git' })
    reopened.close()
  })
})
