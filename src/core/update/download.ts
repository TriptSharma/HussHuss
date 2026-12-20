import { createWriteStream } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Release } from './release'
import { verifyDownload, verifySumsSignature } from './verify'

// Downloads with Node's fetch, never Chromium's download manager: Chromium quarantines what it saves, and a
// quarantined app gets Gatekeeper's "can't be opened" on its first launch (docs/PLATFORMS.md §3.2).

/** Saves `url` to `path`; `progress` gets the bytes so far and the total, when the server says it. */
export async function downloadFile(url: string, path: string, options: { fetcher?: typeof fetch; progress?: (done: number, total?: number) => void } = {}): Promise<void> {
  const response = await (options.fetcher ?? fetch)(url, { headers: { 'User-Agent': 'HussHuss-updater' } })
  if (!response.ok || !response.body) throw new Error(`couldn't download ${url}: ${response.status} ${response.statusText}`)
  const total = Number(response.headers.get('content-length')) || undefined
  let done = 0
  const count = new Transform({
    transform(chunk: Buffer, _encoding, next) {
      done += chunk.length
      options.progress?.(done, total)
      next(null, chunk)
    },
  })
  try {
    await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream), count, createWriteStream(path))
  } catch (error) {
    await rm(path, { force: true })
    throw error
  }
}

const fetchText = async (url: string, fetcher: typeof fetch): Promise<Buffer> => {
  const response = await fetcher(url, { headers: { 'User-Agent': 'HussHuss-updater' } })
  if (!response.ok) throw Object.assign(new Error(`couldn't download ${url}: ${response.status} ${response.statusText}`), { status: response.status })
  return Buffer.from(await response.arrayBuffer())
}

/**
 * Downloads the release's zip, SHA256SUMS and SHA256SUMS.sig into `folder` and verifies them (verify.ts).
 * The small files come first, so a release that fails the signature is refused before the big download.
 * Resolves with the zip's path.
 */
export async function downloadRelease(
  release: Release,
  folder: string,
  options: { publicKey: string; fetcher?: typeof fetch; progress?: (done: number, total?: number) => void },
): Promise<string> {
  const fetcher = options.fetcher ?? fetch
  await rm(folder, { recursive: true, force: true })
  await mkdir(folder, { recursive: true })
  const sums = await fetchText(release.sums.url, fetcher)
  const signature = release.signature ? (await fetchText(release.signature.url, fetcher)).toString('utf8') : undefined
  // Check the signature now, before the download; verifyDownload checks it again with the zip.
  const zipPath = join(folder, release.zip.name)
  verifySumsSignature(sums, signature, options.publicKey)
  await writeFile(join(folder, release.sums.name), sums)
  await downloadFile(release.zip.url, zipPath, { fetcher, progress: options.progress })
  await verifyDownload({ zipPath, zipName: release.zip.name, sums, signature, publicKey: options.publicKey })
  return zipPath
}
