import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterAll, expect, test } from 'vitest'
import { canSandbox } from '../../test/helpers'
import { type InstallSystem, SWAP_SCRIPT, bundleOf, checkInstallable, cleanOldCopies, helpersOf, nodeInstallSystem, parseElapsed, stageUpdate } from './install'

/** An InstallSystem with scripted command results and an in-memory file list. */
function fakeSystem(options: { results?: Record<string, { code: number; stdout?: string; stderr?: string }>; files?: string[]; readOnly?: string[]; modified?: Record<string, number> } = {}) {
  const files = new Set(options.files ?? [])
  const commands: string[] = []
  let temp = 0
  const system: InstallSystem = {
    async run(command, args) {
      const line = [command.split('/').pop(), ...args].join(' ')
      commands.push(line)
      const key = Object.keys(options.results ?? {}).find((k) => line.startsWith(k))
      const result = key ? options.results![key]! : { code: 0 }
      if (line.startsWith('ditto') && result.code === 0) files.add(join(args[3]!, 'HussHuss.app'))
      return { stdout: '', stderr: '', ...result }
    },
    writable: async (path) => !(options.readOnly ?? []).includes(path),
    exists: async (path) => files.has(path),
    mkdir: async (path) => void files.add(path),
    mkdtemp: async (prefix) => `${prefix}${++temp}`,
    remove: async (path) => {
      commands.push(`remove ${path}`)
      for (const file of [...files]) if (file === path || file.startsWith(`${path}/`)) files.delete(file)
    },
    list: async (path) => [...files].filter((f) => f.startsWith(`${path}/`) && !f.slice(path.length + 1).includes('/')).map((f) => f.slice(path.length + 1)),
    modified: async (path) => options.modified?.[path] ?? 0,
  }
  return { system, commands, files }
}

const target = '/Users/me/Applications/HussHuss.app'

test('finds the bundle of the running executable', () => {
  expect(bundleOf('/Applications/HussHuss.app/Contents/MacOS/HussHuss')).toBe('/Applications/HussHuss.app')
  expect(bundleOf('/usr/local/bin/node')).toBeUndefined()
  expect(bundleOf('/x/Contents/MacOS/HussHuss')).toBeUndefined()
})

test('refuses locations it cannot replace, and says to run install.sh', async () => {
  await expect(checkInstallable(undefined, fakeSystem().system)).rejects.toThrow(/isn't running from an app bundle/)
  await expect(checkInstallable('/private/var/folders/x/AppTranslocation/ABC/d/HussHuss.app', fakeSystem().system)).rejects.toThrow(/App Translocation/)
  await expect(checkInstallable('/Applications/HussHuss.app', fakeSystem({ readOnly: ['/Applications'] }).system)).rejects.toThrow(/can't write to \/Applications.*install\.sh/)
  await expect(checkInstallable('/Applications/HussHuss.app', fakeSystem({ readOnly: ['/Applications/HussHuss.app'] }).system)).rejects.toThrow(/another user's copy.*install\.sh/)
  await expect(checkInstallable(target, fakeSystem().system)).resolves.toBe('/Users/me/Applications')
})

test('stages beside the app: unpacks with ditto, checks the signature and version, strips quarantine only if present', async () => {
  const plain = fakeSystem({ results: { 'plutil': { code: 0, stdout: '0.2.0\n' }, 'xattr -p': { code: 1 } } })
  const staged = await stageUpdate({ zipPath: '/tmp/u.zip', target, version: '0.2.0', system: plain.system })
  expect(staged).toEqual({ stage: '/Users/me/Applications/.husshuss-update/stage-1', app: '/Users/me/Applications/.husshuss-update/stage-1/HussHuss.app', quarantined: false })
  expect(plain.commands).toEqual([
    'ditto -x -k /tmp/u.zip /Users/me/Applications/.husshuss-update/stage-1',
    'codesign --verify --deep --strict /Users/me/Applications/.husshuss-update/stage-1/HussHuss.app',
    'plutil -extract CFBundleShortVersionString raw -o - /Users/me/Applications/.husshuss-update/stage-1/HussHuss.app/Contents/Info.plist',
    'xattr -p com.apple.quarantine /Users/me/Applications/.husshuss-update/stage-1/HussHuss.app',
  ])
  const quarantined = fakeSystem({ results: { 'plutil': { code: 0, stdout: '0.2.0' }, 'xattr -p': { code: 0, stdout: '0083;…' } } })
  expect((await stageUpdate({ zipPath: '/tmp/u.zip', target, version: '0.2.0', system: quarantined.system })).quarantined).toBe(true)
  expect(quarantined.commands.at(-1)).toBe('xattr -dr com.apple.quarantine /Users/me/Applications/.husshuss-update/stage-1/HussHuss.app')
})

test('a staging failure removes the staging folder and says why', async () => {
  const cases: [Parameters<typeof fakeSystem>[0], RegExp][] = [
    [{ results: { ditto: { code: 1, stderr: 'bad zip' } } }, /couldn't unpack the update: bad zip/],
    [{ results: { codesign: { code: 1, stderr: 'a sealed resource is missing or invalid' } } }, /code signature is broken.*sealed resource/],
    [{ results: { plutil: { code: 0, stdout: '0.1.9' } } }, /says it is version 0\.1\.9, not 0\.2\.0/],
  ]
  for (const [options, error] of cases) {
    const fake = fakeSystem(options)
    await expect(stageUpdate({ zipPath: '/tmp/u.zip', target, version: '0.2.0', system: fake.system })).rejects.toThrow(error)
    expect(fake.commands.at(-1)).toBe('remove /Users/me/Applications/.husshuss-update/stage-1')
  }
  // A zip without HussHuss.app: ditto "succeeds" but nothing appears.
  const empty = fakeSystem()
  empty.system.run = async () => ({ code: 0, stdout: '', stderr: '' })
  await expect(stageUpdate({ zipPath: '/tmp/u.zip', target, version: '0.2.0', system: empty.system })).rejects.toThrow(/no HussHuss\.app inside/)
})

test('reads ps elapsed times and finds helpers started from a copy', () => {
  expect(parseElapsed('05')).toBeUndefined()
  expect(parseElapsed('01:05')).toBe(65)
  expect(parseElapsed('2:01:05')).toBe(7265)
  expect(parseElapsed('3-02:01:05')).toBe(3 * 86400 + 7265)
  const ps = [
    `  10:00 ${target}/Contents/MacOS/HussHuss ${target}/Contents/Resources/app.asar/out/main/runner.js --hub x`,
    `  00:05 ${target}/Contents/MacOS/HussHuss`,
    `  10:00 ${target}/Contents/Frameworks/HussHuss Helper (GPU).app/Contents/MacOS/HussHuss Helper (GPU)`,
    `  10:00 /Applications/HussHuss.app/Contents/MacOS/HussHuss /Applications/HussHuss.app/Contents/Resources/app.asar/out/main/mcp.js`,
    `  10:00 grep ${target}/Contents/MacOS/`,
  ].join('\n')
  expect(helpersOf(target, ps, 10_000)).toEqual([
    { started: 9400, args: `${target}/Contents/MacOS/HussHuss ${target}/Contents/Resources/app.asar/out/main/runner.js --hub x` },
    { started: 9995, args: `${target}/Contents/MacOS/HussHuss` },
  ])
})

test('keeps an old copy while a helper started before the swap runs, then deletes it; removes day-old staging folders', async () => {
  const updates = '/Users/me/Applications/.husshuss-update'
  const now = 1_000_000_000
  const files = [`${updates}/old-999999000`, `${updates}/old-999999990`, `${updates}/stage-1`, `${updates}/stage-2`]
  // A runner started 1500s ago (before the first swap, 1000s ago); the new window started 5s ago.
  const ps = `25:00 ${target}/Contents/MacOS/HussHuss ${target}/Contents/Resources/app.asar/out/main/runner.js\n00:05 ${target}/Contents/MacOS/HussHuss\n`
  const fake = fakeSystem({ files, results: { ps: { code: 0, stdout: ps } }, modified: { [`${updates}/stage-1`]: now * 1000 - 2 * 86400_000, [`${updates}/stage-2`]: now * 1000 - 60_000 } })
  expect(await cleanOldCopies(target, fake.system, now * 1000)).toEqual([`${updates}/old-999999000`, `${updates}/old-999999990`])
  expect(fake.commands.filter((c) => c.startsWith('remove'))).toEqual([`remove ${updates}/stage-1`])

  // The runner has stopped: both old copies go.
  const later = fakeSystem({ files, results: { ps: { code: 0, stdout: `00:05 ${target}/Contents/MacOS/HussHuss\n` } }, modified: { [`${updates}/stage-1`]: now * 1000, [`${updates}/stage-2`]: now * 1000 } })
  expect(await cleanOldCopies(target, later.system, now * 1000)).toEqual([])
  expect(later.commands.filter((c) => c.startsWith('remove'))).toEqual([`remove ${updates}/old-999999000`, `remove ${updates}/old-999999990`])

  // The window the swap helper reopens starts 3s or more after the swap, so it doesn't keep the old copy.
  const reopened = fakeSystem({ files: [`${updates}/old-999999990`], results: { ps: { code: 0, stdout: `00:07 ${target}/Contents/MacOS/HussHuss\n` } } })
  expect(await cleanOldCopies(target, reopened.system, now * 1000)).toEqual([])

  // Without the process list, everything stays.
  const blind = fakeSystem({ files, results: { ps: { code: 1 } } })
  expect(await cleanOldCopies(target, blind.system, now * 1000)).toHaveLength(4)
  expect(blind.commands.some((c) => c.startsWith('remove'))).toBe(false)
})

// The swap helper itself, run with /bin/sh on throwaway folders. It never opens anything ('none').
const root = mkdtempSync(join(tmpdir(), 'husshuss-swap-'))
const children: ChildProcess[] = []
afterAll(() => {
  for (const child of children) child.kill('SIGKILL')
  rmSync(root, { recursive: true, force: true })
})

function fakeInstall(name: string) {
  const dest = join(root, name)
  const app = join(dest, 'HussHuss.app')
  const updates = join(dest, '.husshuss-update')
  const stage = join(updates, 'stage-1')
  mkdirSync(join(app, 'Contents/MacOS'), { recursive: true })
  writeFileSync(join(app, 'Contents/version'), 'old')
  mkdirSync(join(stage, 'HussHuss.app/Contents'), { recursive: true })
  writeFileSync(join(stage, 'HussHuss.app/Contents/version'), 'new')
  writeFileSync(join(stage, 'swap.sh'), SWAP_SCRIPT)
  return { dest, app, updates, stage, newApp: join(stage, 'HussHuss.app') }
}

/** A stand-in process with the given command line ($0), as ps shows it. */
function fakeProcess(commandLine: string): ChildProcess {
  const child = spawn('/usr/bin/perl', ['-e', `$0 = shift; sleep 60`, commandLine], { stdio: 'ignore' })
  children.push(child)
  return child
}

function runSwap(f: ReturnType<typeof fakeInstall>, pid: number): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn('/bin/sh', [join(f.stage, 'swap.sh'), String(pid), f.app, f.newApp, f.updates, f.stage, 'none'])
    let output = ''
    child.stdout.on('data', (d) => (output += d))
    child.stderr.on('data', (d) => (output += d))
    child.on('exit', (code) => resolve({ code, output }))
  })
}

/** A minimal asar archive holding a.txt: two Chromium pickles (the header's size, then the JSON header), then the data. */
function asarArchive(): Buffer {
  const json = Buffer.from(JSON.stringify({ files: { 'a.txt': { size: 1, offset: '0' } } }))
  const padded = Math.ceil(json.length / 4) * 4
  const header = Buffer.alloc(8 + padded)
  header.writeUInt32LE(4 + padded, 0)
  header.writeUInt32LE(json.length, 4)
  json.copy(header, 8)
  const size = Buffer.alloc(8)
  size.writeUInt32LE(4, 0)
  size.writeUInt32LE(header.length, 4)
  return Buffer.concat([size, header, Buffer.from('a')])
}

// npm test runs under Electron, where fs.rm fails on this (ENOTEMPTY): its fs takes app.asar for a folder.
test('deletes an old copy, app.asar included', async () => {
  const old = join(root, 'delete', 'old-1')
  mkdirSync(join(old, 'Contents/Resources'), { recursive: true })
  const electron = process as { noAsar?: boolean }
  electron.noAsar = true // Electron's fs won't write an archive otherwise
  try {
    writeFileSync(join(old, 'Contents/Resources/app.asar'), asarArchive())
  } finally {
    electron.noAsar = false
  }
  await nodeInstallSystem.remove(old)
  expect(existsSync(old)).toBe(false)
})

test('the swap helper waits for the app to quit, swaps the bundles and deletes the old copy', async () => {
  const f = fakeInstall('plain')
  const app = fakeProcess('pretend-app')
  await sleep(100)
  const swapped = runSwap(f, app.pid!)
  await sleep(300)
  expect(readFileSync(join(f.app, 'Contents/version'), 'utf8')).toBe('old') // still waiting
  app.kill()
  const { code, output } = await swapped
  expect(code).toBe(0)
  expect(output).toMatch(/installed the update/)
  expect(output).toMatch(/deleted the old copy/)
  expect(readFileSync(join(f.app, 'Contents/version'), 'utf8')).toBe('new')
  expect(readdirSync(f.updates)).toEqual([])
})

// It counts them with ps, which the agents' sandbox doesn't start.
test.runIf(canSandbox)('the swap helper keeps the old copy while helpers from it still run', async () => {
  const f = fakeInstall('helpers')
  fakeProcess(`${f.app}/Contents/MacOS/HussHuss ${f.app}/Contents/Resources/app.asar/out/main/runner.js --hub x`)
  await sleep(200)
  const { code, output } = await runSwap(f, 999_999) // an app that has already quit
  expect(code).toBe(0)
  expect(output).toMatch(/kept the old copy in .*old-\d+: 1 helper process\(es\)/)
  expect(readFileSync(join(f.app, 'Contents/version'), 'utf8')).toBe('new')
  const old = readdirSync(f.updates)
  expect(old).toHaveLength(1)
  expect(readFileSync(join(f.updates, old[0]!, 'Contents/version'), 'utf8')).toBe('old')
})

test('the swap helper puts the old copy back when the new one cannot move in', async () => {
  const f = fakeInstall('restore')
  rmSync(f.newApp, { recursive: true }) // nothing to move in
  const { code, output } = await runSwap(f, 999_999)
  expect(code).toBe(1)
  expect(output).toMatch(/old one is back in place/)
  expect(readFileSync(join(f.app, 'Contents/version'), 'utf8')).toBe('old')
  expect(existsSync(f.stage)).toBe(false)
  expect(readdirSync(f.updates)).toEqual([])
})
