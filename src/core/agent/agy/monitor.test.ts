import { appendFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { tempDir, waitUntil } from '../../../test/helpers'
import { monitorAgy } from './monitor'

const attempt = (n: number, error = '503, Message: This model is currently experiencing high demand') =>
  `I1223 22:43:17.705216     315 machine_generate.go:599] Run: attempt ${n} failed (Error ${error})\n`
const quota = '429, Message: You exceeded your current quota'

it('ignores old lines, reports the first silent 503 once and upgrades to quota', async () => {
  const dir = await tempDir('agy diagnostics')
  const path = join(dir.path, 'agent.log')
  writeFileSync(path, attempt(1, quota))
  const issues: string[] = []
  const watcher = monitorAgy(path, issue => issues.push(issue))
  try {
    appendFileSync(path, attempt(1))
    await waitUntil('silent 503 warning', () => issues.length > 0)
    expect(issues).toEqual(['overload'])
    appendFileSync(path, attempt(1) + attempt(2) + attempt(5, quota))
    watcher.close('failed')
    expect(issues).toEqual(['overload', 'quota'])
  } finally {
    watcher.close()
    await dir.remove()
  }
})

it('ignores a transient 429, ordinary output, and accepts an ACP quota failure without a log', async () => {
  const dir = await tempDir('agy limits')
  const path = join(dir.path, 'missing.log')
  const issues: string[] = []
  try {
    const watcher = monitorAgy(path, issue => issues.push(issue))
    writeFileSync(path, 'Error ' + quota + '\n' + attempt(1, '429, retry later'))
    watcher.close('other failure')
    expect(issues).toEqual([])
    monitorAgy(path + '.absent', issue => issues.push(issue)).close('agent executor error: generating and executing: Error ' + quota)
    monitorAgy(path + '.absent', issue => issues.push(issue)).close('agent executor error: Error 503, Message: high demand')
    expect(issues).toEqual(['quota', 'overload'])
  } finally {
    await dir.remove()
  }
})

it('discards pending retries after progress and ignores new bytes after close', async () => {
  const dir = await tempDir('agy recovery')
  const path = join(dir.path, 'agent.log')
  const issues: string[] = []
  const watcher = monitorAgy(path, issue => issues.push(issue))
  try {
    writeFileSync(path, attempt(1) + attempt(2) + attempt(3))
    watcher.progress()
    appendFileSync(path, attempt(4, '429, retry later'))
    watcher.close('other failure')
    appendFileSync(path, attempt(5, quota))
    watcher.close(quota)
    expect(issues).toEqual([])
  } finally {
    watcher.close()
    await dir.remove()
  }
})
