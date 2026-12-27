import { execFile } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { chmod, lstat, mkdir, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { developerTools } from './command-safety'

const run = promisify(execFile)

/**
 * The agents' temporary files, one folder each, on a disk image of their own. Commands may make git repositories
 * there, and macOS can't move a folder to another disk, so none can end up in a project (command-safety.ts).
 * The files last until the Mac restarts, like other temporary files, or until the agent's branch is gone.
 * shortcut: a chat without a branch keeps its folder until then; delete old ones here if the disk's 50 GB fills up.
 */
export class TempDisk {
  private ready: Promise<unknown> = Promise.resolve()

  /** `mount` is short, because a socket's path can't be longer than 104 bytes. `image` is the disk's file. */
  constructor(
    private readonly mount: string,
    private readonly image: string,
  ) {}

  /** The agent's folder, made if needed. */
  async open(agent: string): Promise<string> {
    const attached = this.ready.then(() => this.attach()) // one at a time, and each time, in case you ejected it
    this.ready = attached.catch(() => undefined)
    const root = await attached
    const path = join(root, agent.slice(0, 8))
    // /usr/bin/git and python3 look up the real tool at every start, slowly, unless its place is saved for this home. Commands can't
    // save it. This git isn't in the sandbox, so it doesn't read the home's .gitconfig, which is the agent's.
    if (await mkdir(path, { recursive: true, mode: 0o700 }) && developerTools)
      for (const tool of ['git', 'python3']) await run(`/usr/bin/${tool}`, ['--version'], { env: { HOME: path, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).catch(() => undefined)
    return path
  }

  /** The agent's folder, if one of its commands has made it. */
  find(agent: string): string | undefined {
    const path = join(this.mount, agent.slice(0, 8))
    return existsSync(path) ? path : undefined
  }

  async remove(agent: string): Promise<void> {
    await rm(join(this.mount, agent.slice(0, 8)), { recursive: true, force: true })
  }

  private async attach(): Promise<string> {
    await mkdir(this.mount, { recursive: true, mode: 0o700 })
    const root = await realpath(this.mount)
    // The mount point is in /private/tmp, where another user of this Mac could have made it first.
    const found = await lstat(this.mount)
    if (!found.isDirectory() || found.uid !== process.getuid!()) throw new Error(`${this.mount} belongs to someone else`)
    if (found.dev !== statSync(join(root, '..')).dev) return root // still attached: agentd restarted, the Mac didn't
    await rm(this.image, { force: true })
    await run('/usr/bin/hdiutil', ['create', '-quiet', '-type', 'SPARSE', '-size', '50g', '-fs', 'APFS', '-volname', 'HussHuss temporary files', this.image])
    await run('/usr/bin/hdiutil', ['attach', '-quiet', '-nobrowse', '-noautoopen', '-owners', 'on', '-mountpoint', root, this.image])
    await chmod(root, 0o700)
    return root
  }
}
