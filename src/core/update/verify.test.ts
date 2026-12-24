import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, expect, test } from 'vitest'
import type { Release } from './release'
import { downloadRelease } from './download'
import { VerifyError, parseSums, verifyDownload, verifySumsSignature } from './verify'

const folder = mkdtempSync(join(tmpdir(), 'husshuss-verify-'))
afterAll(() => rmSync(folder, { recursive: true, force: true }))

function releaseKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url').toString('base64')
  return { publicKey: raw, sign: (data: Buffer) => sign(null, data, privateKey).toString('base64') + '\n' }
}

const key = releaseKey()
const zipName = 'HussHuss-0.2.0-mac-arm64.zip'
const zipBytes = Buffer.from('pretend this is a zip')
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const sums = Buffer.from(`${sha(zipBytes)}  ${zipName}\n${sha(Buffer.from('dmg'))}  HussHuss-0.2.0-mac-arm64.dmg\n`)
const zipPath = join(folder, zipName)
writeFileSync(zipPath, zipBytes)

test('parses sha256sum and shasum lines', () => {
  const parsed = parseSums(`${'A'.repeat(64)}  one.zip\n${'b'.repeat(64)} *two.zip\nnot a line\n`)
  expect([...parsed]).toEqual([
    ['one.zip', 'a'.repeat(64)],
    ['two.zip', 'b'.repeat(64)],
  ])
})

test('accepts a signed SHA256SUMS whose line matches the zip', async () => {
  await expect(verifyDownload({ zipPath, zipName, sums, signature: key.sign(sums), publicKey: key.publicKey })).resolves.toBe(sha(zipBytes))
})

test('refuses a tampered zip', async () => {
  const tampered = join(folder, 'tampered.zip')
  writeFileSync(tampered, Buffer.concat([zipBytes, Buffer.from('!')]))
  await expect(verifyDownload({ zipPath: tampered, zipName, sums, signature: key.sign(sums), publicKey: key.publicKey })).rejects.toThrow(/SHA-256 of HussHuss-0\.2\.0-mac-arm64\.zip is .* but SHA256SUMS says/)
})

test('refuses a tampered SHA256SUMS, even one that matches the tampered zip', async () => {
  const evil = Buffer.from('evil zip')
  const evilPath = join(folder, 'evil.zip')
  writeFileSync(evilPath, evil)
  const forged = Buffer.from(`${sha(evil)}  ${zipName}\n`)
  await expect(verifyDownload({ zipPath: evilPath, zipName, sums: forged, signature: key.sign(sums), publicKey: key.publicKey })).rejects.toThrow(/doesn't match SHA256SUMS/)
})

test('refuses a missing signature, a malformed one and one from another key, when a key is built in', () => {
  expect(() => verifySumsSignature(sums, undefined, key.publicKey)).toThrow(/no SHA256SUMS\.sig/)
  expect(() => verifySumsSignature(sums, 'bm90IGEgc2lnbmF0dXJl', key.publicKey)).toThrow(/not an ed25519 signature/)
  expect(() => verifySumsSignature(sums, releaseKey().sign(sums), key.publicKey)).toThrow(VerifyError)
  expect(() => verifySumsSignature(sums, key.sign(sums), 'c2hvcnQ=')).toThrow(/32 bytes/)
})

test('without a built-in key, SHA256SUMS alone decides', async () => {
  await expect(verifyDownload({ zipPath, zipName, sums, publicKey: '' })).resolves.toBe(sha(zipBytes))
  await expect(verifyDownload({ zipPath, zipName: 'HussHuss-9.9.9-mac-arm64.zip', sums, publicKey: '' })).rejects.toThrow(/no line for/)
})

const release: Release = {
  version: '0.2.0',
  tag: 'v0.2.0',
  prerelease: false,
  notesUrl: 'https://example.test/v0.2.0',
  zip: { name: zipName, url: 'https://example.test/zip' },
  sums: { name: 'SHA256SUMS', url: 'https://example.test/sums' },
  signature: { name: 'SHA256SUMS.sig', url: 'https://example.test/sig' },
}

function fakeFetch(files: Record<string, Buffer | string>) {
  const asked: string[] = []
  const fetcher = (async (url: string) => {
    asked.push(url.split('/').pop()!)
    const body = files[url.split('/').pop()!]
    return body === undefined ? new Response('missing', { status: 404, statusText: 'Not Found' }) : new Response(body, { headers: { 'content-length': String(Buffer.byteLength(body)) } })
  }) as typeof fetch
  return { fetcher, asked }
}

test('downloadRelease fetches the small files first and refuses a bad signature before the zip', async () => {
  const good = fakeFetch({ zip: zipBytes, sums, sig: key.sign(sums) })
  const progress: number[] = []
  const path = await downloadRelease(release, join(folder, 'good'), { publicKey: key.publicKey, fetcher: good.fetcher, progress: (done) => progress.push(done) })
  expect(good.asked).toEqual(['sums', 'sig', 'zip'])
  expect(progress.at(-1)).toBe(zipBytes.length)
  expect(path).toBe(join(folder, 'good', zipName))

  const unsigned = fakeFetch({ zip: zipBytes, sums })
  await expect(downloadRelease({ ...release, signature: undefined }, join(folder, 'unsigned'), { publicKey: key.publicKey, fetcher: unsigned.fetcher })).rejects.toThrow(/no SHA256SUMS\.sig/)
  expect(unsigned.asked).toEqual(['sums'])

  const missing = fakeFetch({ zip: zipBytes, sums })
  await expect(downloadRelease(release, join(folder, 'missing'), { publicKey: key.publicKey, fetcher: missing.fetcher })).rejects.toThrow(/404/)

  const corrupt = fakeFetch({ zip: Buffer.from('cut sho'), sums, sig: key.sign(sums) })
  await expect(downloadRelease(release, join(folder, 'corrupt'), { publicKey: key.publicKey, fetcher: corrupt.fetcher })).rejects.toThrow(/SHA-256/)
})

test("scripts/release-signing.mjs's key and signature are what the app checks", async () => {
  const { execFileSync } = await import('node:child_process')
  const { readFileSync } = await import('node:fs')
  const script = join(__dirname, '../../../scripts/release-signing.mjs')
  const lines = execFileSync(process.execPath, [script, 'keygen'], { encoding: 'utf8' }).split('\n')
  const secret = lines[lines.findIndex((l) => l.startsWith('UPDATE_SIGNING_KEY')) + 1]!
  const publicKey = lines[lines.findIndex((l) => l.startsWith('UPDATE_PUBLIC_KEY')) + 1]!
  const file = join(folder, 'SHA256SUMS')
  writeFileSync(file, sums)
  execFileSync(process.execPath, [script, 'sign', file], { env: { ...process.env, UPDATE_SIGNING_KEY: secret } })
  const signature = readFileSync(`${file}.sig`, 'utf8')
  expect(() => verifySumsSignature(sums, signature, publicKey)).not.toThrow()
  expect(() => verifySumsSignature(Buffer.concat([sums, Buffer.from('x')]), signature, publicKey)).toThrow(VerifyError)
})
