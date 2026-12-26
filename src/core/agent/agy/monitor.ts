import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs'
import type { ProviderIssue } from '../interface'

// Only inspect provider diagnostics. Ordinary model output and tool results are untrusted.
function quota(message: string): boolean {
  return /\b(?:429|RESOURCE_EXHAUSTED)\b/i.test(message) &&
    /exceeded your current quota|quota exceeded|quota exhausted|daily (?:limit|quota) (?:reached|exceeded)|insufficient_quota/i.test(message)
}

/** Tail only this turn's new bytes. agy can keep retrying without sending an ACP event. */
export function monitorAgy(path: string, notify: (issue: ProviderIssue) => void) {
  let initial
  try {
    initial = statSync(path, { throwIfNoEntry: false })
  } catch {
    // No readable log yet. ACP failures can still provide a quota diagnostic.
  }
  let inode = initial?.ino
  let offset = initial?.size ?? 0
  let pending = ''
  let closed = false
  let reported: ProviderIssue | undefined
  const report = (issue: ProviderIssue) => {
    if (reported === issue || reported === 'quota') return
    reported = issue
    notify(issue)
  }
  const read = (skip = false) => {
    if (closed) return
    let fd: number | undefined
    try {
      fd = openSync(path, 'r')
      const stat = fstatSync(fd)
      if (inode !== stat.ino || stat.size < offset) {
        inode = stat.ino
        offset = 0
        pending = ''
      }
      if (skip) {
        offset = stat.size
        pending = ''
        return
      }
      if (stat.size === offset) return
      const from = Math.max(offset, stat.size - 65536)
      const buffer = Buffer.alloc(stat.size - from)
      const bytes = readSync(fd, buffer, 0, buffer.length, from)
      const lines = ((from === offset ? pending : '') + buffer.toString('utf8', 0, bytes)).split('\n')
      offset = from + bytes
      pending = lines.pop()!.slice(-4096)
      for (const line of lines) {
        const match = /machine_generate\.go:\d+\] Run: attempt \d+ failed \(Error (\d+)\b/.exec(line)
        if (!match) continue
        if (quota(line)) report('quota')
        if (match[1] === '503') report('overload')
      }
    } catch {
      // Missing or rotating logs must never interrupt an ACP session.
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
  }
  // Poll rather than watchFile: its first stat is async, so it misses bytes written before that stat ends.
  const timer = setInterval(read, 100)
  timer.unref()
  return {
    progress() {
      // A reply may beat the next filesystem notification. Discard those older retries.
      read(true)
      reported = undefined
    },
    close(failure?: string) {
      if (closed) return
      if (failure) {
        read()
        if (quota(failure)) report('quota')
        else if (/\b(?:Error|HTTP) 503\b/i.test(failure)) report('overload')
      }
      closed = true
      clearInterval(timer)
    },
  }
}
