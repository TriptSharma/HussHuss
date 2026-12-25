import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { tempDir } from '../../test/helpers'
import { cleanEnvironment } from '../tmux/tmux'
import { bundledTerminfoDirs, bundledTool } from './bundled'
import { setCurrentTools } from './current'
import { type DiscoveryHost, platformFor } from './platform'
import type { ToolReport, ToolStatus } from './types'

const host = (executables: string[], dirs: Record<string, string[]> = {}): DiscoveryHost => ({
  home: '/Users/me',
  env: {},
  isExecutable: (path) => executables.includes(path),
  listDir: (path) => dirs[path] ?? [],
  readFile: () => undefined,
  run: async () => ({ stdout: '', code: 1, timedOut: false }),
})

describe('bundledTool', () => {
  it('finds <resources>/bin/<tool>, with the platform’s executable name', () => {
    expect(bundledTool('tmux', '/App/Resources', platformFor('darwin'), host(['/App/Resources/bin/tmux']))).toBe('/App/Resources/bin/tmux')
    expect(bundledTool('tmux', '/App/Resources', platformFor('darwin'), host([]))).toBeUndefined()
    // A platform whose executables end in .exe, as Windows' will.
    const exe = { ...platformFor('darwin'), executableName: (tool: string) => `${tool}.exe` }
    expect(bundledTool('tmux', '/App/Resources', exe, host(['/App/Resources/bin/tmux.exe']))).toBe('/App/Resources/bin/tmux.exe')
  })

  it('puts the terminfo beside it before the system’s, and the extended one after, when they have entries', () => {
    const tmux = '/App/Resources/bin/tmux'
    expect(bundledTerminfoDirs(tmux, host([], { '/App/Resources/terminfo': ['74'], '/App/Resources/terminfo-extended': ['78'] }))).toBe('/App/Resources/terminfo::/App/Resources/terminfo-extended')
    expect(bundledTerminfoDirs(tmux, host([], { '/App/Resources/terminfo': ['74'] }))).toBe('/App/Resources/terminfo:')
    expect(bundledTerminfoDirs(tmux, host([]))).toBeUndefined()
  })
})

describe('cleanEnvironment and the bundled terminfo', () => {
  const report = (tmux: Partial<ToolStatus>): ToolReport => {
    const status = (tool: ToolStatus['tool']): ToolStatus => ({ tool, path: null, source: null, searched: [] })
    return {
      tools: { tmux: { ...status('tmux'), ...tmux }, claude: status('claude'), codex: status('codex'), agy: status('agy'), git: status('git') },
      shellPath: null,
      agentPath: '/usr/bin:/bin',
      scannedAt: 0,
    }
  }
  afterEach(() => setCurrentTools(undefined))

  it('puts the terminfo shipped beside the bundled tmux first, then the system’s, and nothing for another tmux', async () => {
    const dir = await tempDir('resources')
    try {
      const tmux = join(dir.path, 'bin', 'tmux')
      mkdirSync(join(dir.path, 'bin'))
      writeFileSync(tmux, '')
      chmodSync(tmux, 0o755)
      mkdirSync(join(dir.path, 'terminfo', '74'), { recursive: true })
      mkdirSync(join(dir.path, 'terminfo-extended', '78'), { recursive: true })

      setCurrentTools(report({ path: tmux, source: 'bundled' }))
      expect(cleanEnvironment({}).TERMINFO_DIRS).toBe(`${join(dir.path, 'terminfo')}::${join(dir.path, 'terminfo-extended')}`)
      setCurrentTools(report({ path: '/opt/homebrew/bin/tmux', source: 'known' }))
      expect(cleanEnvironment({}).TERMINFO_DIRS).toBeUndefined()
    } finally {
      await dir.remove()
    }
  })
})
