import { expect, test } from 'vitest'
import { type GitHubRelease, newestRelease } from './release'

const files = (version: string, sig = true) =>
  [`HussHuss-${version}-mac-arm64.zip`, `HussHuss-${version}-mac-arm64.dmg`, 'SHA256SUMS', ...(sig ? ['SHA256SUMS.sig'] : []), 'install.sh'].map((name) => ({
    name,
    browser_download_url: `https://example.test/v${version}/${name}`,
  }))
const entry = (version: string, more: Partial<GitHubRelease> = {}): GitHubRelease => ({ tag_name: `v${version}`, html_url: `https://example.test/tag/v${version}`, assets: files(version), ...more })

test('picks the newest release with a zip for this platform', () => {
  const releases = [entry('0.3.0', { assets: files('0.3.0').filter((a) => !a.name.endsWith('.zip')) }), entry('0.2.1'), entry('0.10.0', { draft: true }), entry('0.2.0'), { tag_name: 'nightly' }]
  const found = newestRelease(releases, 'o/r', 'mac-arm64', false)!
  expect(found.version).toBe('0.2.1')
  expect(found.zip).toEqual({ name: 'HussHuss-0.2.1-mac-arm64.zip', url: 'https://example.test/v0.2.1/HussHuss-0.2.1-mac-arm64.zip' })
  expect(found.sums.url).toBe('https://example.test/v0.2.1/SHA256SUMS')
  expect(found.signature?.url).toBe('https://example.test/v0.2.1/SHA256SUMS.sig')
  expect(found.notesUrl).toBe('https://example.test/tag/v0.2.1')
  expect(newestRelease(releases, 'o/r', 'linux-x64', false)).toBeUndefined()
})

test('skips pre-releases unless allowed, whether GitHub marks them or the version does', () => {
  const releases = [entry('0.3.0-beta.1'), entry('0.2.5', { prerelease: true }), entry('0.2.0')]
  expect(newestRelease(releases, 'o/r', 'mac-arm64', false)?.version).toBe('0.2.0')
  const found = newestRelease(releases, 'o/r', 'mac-arm64', true)!
  expect(found).toMatchObject({ version: '0.3.0-beta.1', prerelease: true })
})

test('a release without a signature file says so; one without an asset list gets the usual URLs', () => {
  expect(newestRelease([entry('0.2.0', { assets: files('0.2.0', false) })], 'o/r', 'mac-arm64', false)?.signature).toBeUndefined()
  const bare = newestRelease([{ tag_name: 'v0.2.0' }], 'o/r', 'mac-arm64', false)!
  expect(bare.zip.url).toBe('https://github.com/o/r/releases/download/v0.2.0/HussHuss-0.2.0-mac-arm64.zip')
  expect(bare.signature?.url).toBe('https://github.com/o/r/releases/download/v0.2.0/SHA256SUMS.sig')
  expect(bare.notesUrl).toBe('https://github.com/o/r/releases/tag/v0.2.0')
})
