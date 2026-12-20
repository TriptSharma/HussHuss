import { spawn } from 'node:child_process'
import { accessSync, constants, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import type { DiscoveryHost, RunResult } from './platform'

/** Discovery's view of the real machine. */
export function nodeHost(env: NodeJS.ProcessEnv = process.env): DiscoveryHost {
  let accountShell: string | undefined
  try {
    accountShell = userInfo().shell ?? undefined
  } catch {
    // no account entry
  }
  return {
    home: env.HOME || homedir(),
    env,
    accountShell,
    isExecutable(path) {
      try {
        if (!statSync(path).isFile()) return false
        accessSync(path, constants.X_OK)
        return true
      } catch {
        return false
      }
    },
    listDir(path) {
      try {
        return readdirSync(path)
      } catch {
        return []
      }
    },
    readFile(path) {
      try {
        return readFileSync(path, 'utf8')
      } catch {
        return undefined
      }
    },
    run: runWithTimeout,
  }
}

/** Runs a program with no stdin. On timeout its whole process group is killed: a shell's rc files may start children that hold stdout open. */
export function runWithTimeout(command: string, args: string[], { timeoutMs, env }: { timeoutMs: number; env: Record<string, string> }): Promise<RunResult> {
  return new Promise((resolve) => {
    const out: Buffer[] = []
    const err: Buffer[] = []
    let timedOut = false
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    } catch {
      return resolve({ stdout: '', stderr: '', code: null, timedOut: false })
    }
    const timer = setTimeout(() => {
      timedOut = true
      try {
        process.kill(-child.pid!, 'SIGKILL')
      } catch {
        child.kill('SIGKILL')
      }
    }, timeoutMs)
    let done = false
    const finish = (code: number | null) => {
      if (done) return
      done = true
      clearTimeout(timer)
      child.stdout!.destroy()
      child.stderr!.destroy()
      resolve({ stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString(), code, timedOut })
    }
    child.stdout!.on('data', (chunk: Buffer) => out.push(chunk))
    child.stderr!.on('data', (chunk: Buffer) => err.push(chunk))
    child.on('error', () => finish(null))
    child.on('close', (code) => finish(code))
    // Something the shell started in the background may hold stdout open after it exits: don't wait for that.
    child.on('exit', (code) => setTimeout(() => finish(code), 200))
  })
}
