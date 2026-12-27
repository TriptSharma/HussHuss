import { describe, expect, it } from 'vitest'
import { cliInstall, cliUpdate, latestUrl, readLatest, updateCommand } from './cli'

describe('CLI updates', () => {
  it('tells how each CLI was installed from its real path', () => {
    expect(cliInstall('claude', '/opt/homebrew/Caskroom/claude-code/2.1.331/claude')).toEqual({ kind: 'brew', token: 'claude-code', cask: true })
    expect(cliInstall('codex', '/opt/homebrew/Cellar/codex/0.46.0/bin/codex')).toEqual({ kind: 'brew', token: 'codex', cask: false })
    expect(cliInstall('agy', '/opt/homebrew/Caskroom/antigravity-cli/1.6.3,6436761342181376/.homebrew-command-wrappers/agy')).toEqual({ kind: 'brew', token: 'antigravity-cli', cask: true })
    expect(cliInstall('claude', '/Users/me/.nvm/versions/node/v22.3.0/lib/node_modules/@anthropic-ai/claude-code/cli.js')).toEqual({ kind: 'npm', package: '@anthropic-ai/claude-code' })
    expect(cliInstall('codex', '/usr/local/lib/node_modules/@openai/codex/bin/codex.js')).toEqual({ kind: 'npm', package: '@openai/codex' })
    expect(cliInstall('claude', '/Users/me/.local/share/claude/versions/2.1.331')).toEqual({ kind: 'native' })
    expect(cliInstall('claude', '/Users/me/.claude/local/node_modules/.bin/claude')).toEqual({ kind: 'native' })
    expect(cliInstall('codex', '/Users/me/.codex/packages/standalone/releases/0.180.0/codex')).toEqual({ kind: 'native', codexHome: '/Users/me/.codex' })
    // agy's own installer updates itself and publishes no latest version; unknown places aren't guessed at.
    expect(cliInstall('agy', '/Users/me/.local/bin/agy')).toBeUndefined()
    expect(cliInstall('claude', '/somewhere/claude')).toBeUndefined()
  })

  it('reads the latest version where the install method gets its updates', () => {
    const cask = { kind: 'brew', token: 'antigravity-cli', cask: true } as const
    const formula = { kind: 'brew', token: 'codex', cask: false } as const
    expect(latestUrl('agy', cask)).toBe('https://formulae.brew.sh/api/cask/antigravity-cli.json')
    expect(latestUrl('codex', formula)).toBe('https://formulae.brew.sh/api/formula/codex.json')
    expect(latestUrl('codex', { kind: 'npm', package: '@openai/codex' })).toBe('https://registry.npmjs.org/@openai/codex/latest')
    expect(latestUrl('claude', { kind: 'native' })).toBe('https://registry.npmjs.org/@anthropic-ai/claude-code/latest')
    expect(readLatest(cask, { token: 'antigravity-cli', version: '1.6.4,4620199824064512' })).toBe('1.6.4')
    expect(readLatest(formula, { name: 'codex', versions: { stable: '0.180.0' } })).toBe('0.180.0')
    expect(readLatest({ kind: 'npm', package: '@openai/codex' }, { version: '0.180.0' })).toBe('0.180.0')
    expect(readLatest({ kind: 'native' }, { error: 'Not found' })).toBeUndefined()
    expect(readLatest({ kind: 'native' }, null)).toBeUndefined()
  })

  it('updates with the command that matches the install method', () => {
    expect(updateCommand('claude', '/opt/homebrew/bin/claude', { kind: 'brew', token: 'claude-code', cask: true })).toBe('brew upgrade --cask claude-code')
    expect(updateCommand('codex', '/opt/homebrew/bin/codex', { kind: 'brew', token: 'codex', cask: false })).toBe('brew upgrade codex')
    expect(updateCommand('codex', '/usr/local/bin/codex', { kind: 'npm', package: '@openai/codex' })).toBe('npm install -g @openai/codex@latest')
    expect(updateCommand('claude', '/Users/me/.local/bin/claude', { kind: 'native' })).toBe('/Users/me/.local/bin/claude update')
    // Codex updates the CODEX_HOME it was installed in, not the one HussHuss gives its agents.
    expect(updateCommand('codex', '/Users/me/my bin/codex', { kind: 'native', codexHome: '/Users/me/.codex' })).toBe("CODEX_HOME=/Users/me/.codex '/Users/me/my bin/codex' update")
  })

  it('counts only a newer semantic version as an update', () => {
    expect(cliUpdate('claude', '2.1.331', '2.1.358', 'claude update')).toEqual({ cli: 'claude', current: '2.1.331', latest: '2.1.358', command: 'claude update' })
    expect(cliUpdate('claude', '2.1.358', '2.1.358', 'claude update')).toBeUndefined()
    expect(cliUpdate('codex', '0.181.0', '0.180.0', 'codex update')).toBeUndefined()
    expect(cliUpdate('codex', undefined, '0.180.0', 'codex update')).toBeUndefined() // --version didn't answer
    expect(cliUpdate('codex', 'codex-cli dev', '0.180.0', 'codex update')).toBeUndefined()
  })
})
