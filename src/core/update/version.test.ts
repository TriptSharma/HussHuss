import { expect, test } from 'vitest'
import { compareVersions, formatVersion, isNewer, parseVersion } from './version'

test('parses versions and tags, and rejects anything else', () => {
  expect(parseVersion('v1.2.3')).toEqual({ major: 1, minor: 2, patch: 3, prerelease: [] })
  expect(parseVersion('0.2.0-beta.1+build.5')).toEqual({ major: 0, minor: 2, patch: 0, prerelease: ['beta', '1'] })
  for (const bad of ['', '1.2', '1.2.3.4', '01.2.3', 'v', 'latest', '1.2.3-', '1.2.3-beta..1']) expect(parseVersion(bad)).toBeUndefined()
  expect(formatVersion(parseVersion('v1.0.0-rc.2+x')!)).toBe('1.0.0-rc.2')
})

test('orders versions by semver precedence', () => {
  // semver.org §11's example, in order.
  const ordered = ['1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0', '1.0.1', '1.1.0', '1.10.0', '2.0.0']
  for (let i = 0; i < ordered.length - 1; i++) {
    expect(compareVersions(parseVersion(ordered[i]!)!, parseVersion(ordered[i + 1]!)!)).toBeLessThan(0)
    expect(compareVersions(parseVersion(ordered[i + 1]!)!, parseVersion(ordered[i]!)!)).toBeGreaterThan(0)
  }
  expect(compareVersions(parseVersion('1.0.0+a')!, parseVersion('v1.0.0+b')!)).toBe(0)
})

test('isNewer compares against the running version', () => {
  expect(isNewer('v0.2.0', '0.1.0')).toBe(true)
  expect(isNewer('0.1.0', '0.1.0')).toBe(false)
  expect(isNewer('0.1.0', '0.2.0')).toBe(false)
  expect(isNewer('0.2.0-beta.1', '0.1.0')).toBe(true)
  expect(isNewer('0.2.0-beta.1', '0.2.0')).toBe(false)
  expect(isNewer('nonsense', '0.1.0')).toBe(false)
})
