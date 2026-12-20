#!/usr/bin/env node
// The release key for the in-app updater (I5): an ed25519 key whose signature over SHA256SUMS the app checks
// (src/core/update/verify.ts) before it installs an update. How to set it up: docs/RELEASING.md.
//
//   node scripts/release-signing.mjs keygen        prints a new private key (for the UPDATE_SIGNING_KEY secret)
//                                                   and its public key (for UPDATE_PUBLIC_KEY in src/core/update/config.ts)
//   node scripts/release-signing.mjs sign <file>   writes <file>.sig with the private key in $UPDATE_SIGNING_KEY
//
// The private key is PKCS#8 DER, base64, on one line. The public key is its raw 32 bytes, base64. The signature
// is the raw 64-byte ed25519 signature over the file's exact bytes, base64 on one line.
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'

const [command, file] = process.argv.slice(2)
const rawPublic = (key) => Buffer.from(createPublicKey(key).export({ format: 'jwk' }).x, 'base64url').toString('base64')

if (command === 'keygen') {
  const { privateKey } = generateKeyPairSync('ed25519')
  console.log(`UPDATE_SIGNING_KEY (a secret: store it only as the repository's Actions secret):\n${privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64')}\n`)
  console.log(`UPDATE_PUBLIC_KEY (goes in src/core/update/config.ts):\n${rawPublic(privateKey)}`)
} else if (command === 'sign' && file) {
  const secret = process.env.UPDATE_SIGNING_KEY?.trim()
  if (!secret) throw new Error('UPDATE_SIGNING_KEY is not set')
  const key = createPrivateKey({ key: Buffer.from(secret, 'base64'), format: 'der', type: 'pkcs8' })
  writeFileSync(`${file}.sig`, sign(null, readFileSync(file), key).toString('base64') + '\n')
  console.log(`signed ${file} with the key whose public half is ${rawPublic(key)}`)
} else {
  console.error('usage: release-signing.mjs keygen | sign <file>')
  process.exit(2)
}
