// Semantic versions (semver.org 2.0.0), as far as releases need them: X.Y.Z with an optional
// -prerelease and +build. A leading `v` (a tag) is allowed.

export interface Version {
  major: number
  minor: number
  patch: number
  /** Dot-separated identifiers after `-`; empty for a release. */
  prerelease: string[]
}

const PATTERN = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

/** The version, or undefined when `text` isn't one. */
export function parseVersion(text: string): Version | undefined {
  const match = PATTERN.exec(text.trim())
  if (!match) return undefined
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), prerelease: match[4] ? match[4].split('.') : [] }
}

const numeric = (id: string) => /^\d+$/.test(id)

/** Negative when a < b, 0 when equal, positive when a > b, by semver precedence (build metadata ignored). */
export function compareVersions(a: Version, b: Version): number {
  for (const key of ['major', 'minor', 'patch'] as const) if (a[key] !== b[key]) return a[key] - b[key]
  // A release ranks above its own pre-releases.
  if (!a.prerelease.length || !b.prerelease.length) return b.prerelease.length - a.prerelease.length
  for (let i = 0; i < Math.max(a.prerelease.length, b.prerelease.length); i++) {
    const x = a.prerelease[i]
    const y = b.prerelease[i]
    if (x === undefined) return -1 // fewer identifiers rank lower
    if (y === undefined) return 1
    if (x === y) continue
    if (numeric(x) && numeric(y)) return Number(x) - Number(y)
    if (numeric(x)) return -1 // numbers rank below words
    if (numeric(y)) return 1
    return x < y ? -1 : 1
  }
  return 0
}

/** Whether `candidate` is a newer version than `current`; false when either isn't a version. */
export function isNewer(candidate: string, current: string): boolean {
  const a = parseVersion(candidate)
  const b = parseVersion(current)
  return a !== undefined && b !== undefined && compareVersions(a, b) > 0
}

export const formatVersion = (v: Version): string => `${v.major}.${v.minor}.${v.patch}${v.prerelease.length ? `-${v.prerelease.join('.')}` : ''}`
