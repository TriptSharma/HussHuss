import { createHash, createPublicKey, verify } from 'node:crypto'
import { createReadStream } from 'node:fs'

// Checking a downloaded release (I5, docs/PLATFORMS.md §3.4):
// - SHA256SUMS must carry an ed25519 signature (SHA256SUMS.sig) from the release key whenever the app has
//   a public key built in. That stands in for code signing: a release replaced on GitHub without the key fails.
// - The zip's SHA-256 must match its line in SHA256SUMS.
// The signature is the raw 64-byte ed25519 signature over SHA256SUMS's exact bytes, base64 on one line
// (scripts/release-signing.mjs makes it in the release workflow).

export class VerifyError extends Error {
  override readonly name = 'VerifyError'
}

/** SHA256SUMS's lines (`<hex>  <name>` or `<hex> *<name>`, as sha256sum and shasum write them), by file name. */
export function parseSums(text: string): Map<string, string> {
  const sums = new Map<string, string>()
  for (const line of text.split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64}) [ *](.+)$/.exec(line.trim())
    if (match) sums.set(match[2]!, match[1]!.toLowerCase())
  }
  return sums
}

/** The ed25519 public key from its raw 32 bytes, base64 (how the app embeds it). */
export function publicKeyFromBase64(raw: string): ReturnType<typeof createPublicKey> {
  const bytes = Buffer.from(raw.trim(), 'base64')
  if (bytes.length !== 32) throw new VerifyError(`the update key must be 32 bytes, base64; got ${bytes.length}`)
  return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: bytes.toString('base64url') }, format: 'jwk' })
}

/**
 * Checks SHA256SUMS against its signature. With no key built in (`publicKey` empty) there's nothing to check
 * against and it passes; with one, a missing or wrong signature throws.
 */
export function verifySumsSignature(sums: Buffer, signature: string | undefined, publicKey: string): void {
  if (!publicKey) return
  if (signature === undefined) throw new VerifyError('this release has no SHA256SUMS.sig, but this build only accepts signed releases')
  const bytes = Buffer.from(signature.trim(), 'base64')
  if (bytes.length !== 64) throw new VerifyError('SHA256SUMS.sig is not an ed25519 signature')
  if (!verify(null, sums, publicKeyFromBase64(publicKey), bytes)) throw new VerifyError("SHA256SUMS.sig doesn't match SHA256SUMS: the release wasn't signed with HussHuss's release key")
}

export function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    createReadStream(path)
      .on('error', reject)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')))
  })
}

/** Checks the downloaded zip at `zipPath` (named `zipName` in the release) against signed SHA256SUMS. Resolves with its SHA-256. */
export async function verifyDownload(options: { zipPath: string; zipName: string; sums: Buffer; signature?: string; publicKey: string }): Promise<string> {
  verifySumsSignature(options.sums, options.signature, options.publicKey)
  const expected = parseSums(options.sums.toString('utf8')).get(options.zipName)
  if (!expected) throw new VerifyError(`SHA256SUMS has no line for ${options.zipName}`)
  const actual = await sha256File(options.zipPath)
  if (actual !== expected) throw new VerifyError(`the SHA-256 of ${options.zipName} is ${actual}, but SHA256SUMS says ${expected}`)
  return actual
}
