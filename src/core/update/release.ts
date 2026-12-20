import { compareVersions, formatVersion, parseVersion } from './version'

// Finding the newest release on GitHub Releases (I5). Platform-neutral: the asset name carries the
// platform key, `<os>-<arch>` (docs/PLATFORMS.md §6).

/** The placeholder repository of development builds; the release workflow builds with the real one (docs/RELEASING.md). */
export const PLACEHOLDER_REPO = 'OWNER/HussHuss'

/** What GitHub's REST API says about a release, as far as we read it. */
export interface GitHubRelease {
  tag_name: string
  draft?: boolean
  prerelease?: boolean
  html_url?: string
  assets?: { name: string; browser_download_url: string }[]
}

/** A release to update to. */
export interface Release {
  version: string
  tag: string
  prerelease: boolean
  /** The release page, with its notes. */
  notesUrl: string
  zip: { name: string; url: string }
  sums: { name: string; url: string }
  /** The ed25519 signature over SHA256SUMS; absent from releases built without the signing secret. */
  signature?: { name: string; url: string }
}

/** The release's files for `platform` (like `mac-arm64`): the names the release workflow gives them (electron-builder.yml `artifactName`). */
export const zipName = (version: string, platform: string): string => `HussHuss-${version}-${platform}.zip`
export const SUMS = 'SHA256SUMS'
export const SIGNATURE = 'SHA256SUMS.sig'

/** The URL listing the repository's releases, newest first. */
export const releasesUrl = (repo: string): string => `https://api.github.com/repos/${repo}/releases?per_page=30`

/**
 * The newest release in `releases` for `platform`, drafts and releases without a zip for it skipped, and
 * pre-releases skipped unless `allowPrerelease`. GitHub marks pre-releases itself; a version with a `-` counts as one too.
 */
export function newestRelease(releases: GitHubRelease[], repo: string, platform: string, allowPrerelease: boolean): Release | undefined {
  let best: { release: Release; parsed: NonNullable<ReturnType<typeof parseVersion>> } | undefined
  for (const entry of releases) {
    const parsed = typeof entry.tag_name === 'string' ? parseVersion(entry.tag_name) : undefined
    if (!parsed || entry.draft) continue
    const prerelease = entry.prerelease === true || parsed.prerelease.length > 0
    if (prerelease && !allowPrerelease) continue
    const version = formatVersion(parsed)
    const asset = (name: string) => {
      const found = entry.assets?.find((a) => a.name === name)
      if (found) return { name, url: found.browser_download_url }
      // Without an asset list (a trimmed answer), the file's usual URL.
      return entry.assets ? undefined : { name, url: `https://github.com/${repo}/releases/download/${encodeURIComponent(entry.tag_name)}/${name}` }
    }
    const zip = asset(zipName(version, platform))
    const sums = asset(SUMS)
    if (!zip || !sums) continue
    const release: Release = {
      version,
      tag: entry.tag_name,
      prerelease,
      notesUrl: entry.html_url ?? `https://github.com/${repo}/releases/tag/${encodeURIComponent(entry.tag_name)}`,
      zip,
      sums,
      signature: asset(SIGNATURE),
    }
    if (!best || compareVersions(parsed, best.parsed) > 0) best = { release, parsed }
  }
  return best?.release
}

/** Fetches the release list. Unauthenticated: GitHub allows 60 requests an hour per address, plenty at one check per 12 hours. */
export async function fetchReleases(url: string, fetcher: typeof fetch = fetch): Promise<GitHubRelease[]> {
  const response = await fetcher(url, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'HussHuss-updater' } })
  if (!response.ok) throw new Error(`GitHub answered ${response.status} ${response.statusText} for ${url}`)
  const body = (await response.json()) as unknown
  if (!Array.isArray(body)) throw new Error(`expected a list of releases from ${url}`)
  return body as GitHubRelease[]
}
