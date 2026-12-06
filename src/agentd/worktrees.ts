import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { APP_NAME } from '../core/identity'
import { cleanEnvironment } from '../core/tmux/tmux'

// Git worktrees for agents that change files (DESIGN.md §6): each gets its own branch, named
// `husshuss/<agent-name>-<short-id>`, in a worktree under agentd's folder rather than in the repo.

export interface Worktree {
  /** The repository's main checkout, where branches are created and deleted. */
  repo: string
  path: string
  branch: string
  /** The commit the branch started from: the parent's HEAD after its work-in-progress commit. */
  base: string
}

export class GitError extends Error {
  constructor(
    readonly args: string[],
    readonly stderr: string,
  ) {
    super(`git ${args.join(' ')} failed: ${stderr.trim()}`)
    this.name = 'GitError'
  }
}

/** Runs git in `cwd` with agentd's clean environment and resolves with its trimmed stdout. */
export function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile('git', args, { cwd, env: cleanEnvironment() }, (error, stdout, stderr) => (error ? reject(new GitError(args, stderr || error.message)) : resolve(stdout.trim()))),
  )
}

/** A name git accepts as one branch-name component: lowercase letters, digits, `.`, `_` and `-`. */
export const branchSlug = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/^[-.]+|[-.]+$/g, '')
    .replace(/\.lock$/, '') || 'agent'

export class WorktreeManager {
  /** `root`: the folder that holds every worktree, one subfolder per repository. */
  constructor(readonly root: string) {}

  /**
   * Commits the work in progress in `from` (the parent's checkout), then creates a branch from its
   * HEAD in a new worktree: a new worktree has only committed files.
   */
  async create(from: string, agentName: string, agentID: string): Promise<Worktree> {
    const repo = await mainCheckout(from)
    return this.serial(repo, async () => {
      await commitWorkInProgress(from, agentName)
      const base = await git(from, ['rev-parse', 'HEAD'])
      const leaf = `${branchSlug(agentName)}-${agentID.replaceAll('-', '').slice(0, 8)}`
      const branch = `${APP_NAME.toLowerCase()}/${leaf}`
      const path = join(this.root, basename(repo), leaf)
      await mkdir(join(this.root, basename(repo)), { recursive: true })
      await git(repo, ['worktree', 'add', '-b', branch, path, base])
      return { repo, path, branch, base }
    })
  }

  /**
   * Removes the worktree and deletes its branch. With `into`, only once the branch is merged into
   * that branch and the worktree has nothing uncommitted; with `discard`, whatever it holds.
   */
  async remove(worktree: Worktree, options: { into: string } | { discard: true }): Promise<void> {
    const { repo, path, branch } = worktree
    const discard = 'discard' in options
    return this.serial(repo, async () => {
      if (!discard && !(await isMerged(repo, branch, options.into))) throw new GitError(['branch', '-d', branch], `${branch} is not merged into ${options.into}`)
      if (existsSync(path)) await git(repo, ['worktree', 'remove', ...(discard ? ['--force'] : []), path]) // git refuses a worktree with changes
      else await git(repo, ['worktree', 'prune']) // its folder was deleted by hand
      await git(repo, ['branch', '-D', branch]) // merged, checked above, or discarded
    })
  }

  private readonly busy = new Map<string, Promise<unknown>>()

  /** One change per repository at a time: sub-agents spawned together would race for git's index lock. */
  private serial<T>(repo: string, task: () => Promise<T>): Promise<T> {
    const run = (this.busy.get(repo) ?? Promise.resolve()).then(task)
    this.busy.set(repo, run.catch(() => undefined))
    return run
  }
}

/** The repository's main checkout, also when `dir` is inside a linked worktree. */
async function mainCheckout(dir: string): Promise<string> {
  const list = await git(dir, ['worktree', 'list', '--porcelain']).catch((error: GitError) => {
    throw new GitError(error.args, `${dir} is not in a git repository`)
  })
  return list.split('\n', 1)[0]!.slice('worktree '.length) // the main checkout comes first
}

/** Commits everything uncommitted in `dir`. In a repository with no commits yet, it makes the first one. */
async function commitWorkInProgress(dir: string, agentName: string): Promise<void> {
  const unborn = await git(dir, ['rev-parse', '--verify', '--quiet', 'HEAD']).then(
    () => false,
    () => true,
  )
  if (!unborn && !(await git(dir, ['status', '--porcelain']))) return
  await git(dir, ['add', '--all'])
  // --no-verify: a checkpoint, not the agent's own commit, so the project's hooks don't get a say.
  await git(dir, ['commit', '--allow-empty', '--no-verify', '-m', `${APP_NAME}: work in progress before starting ${agentName}`])
}

/** Whether `branch` is fully merged into `into`. */
function isMerged(repo: string, branch: string, into: string): Promise<boolean> {
  return git(repo, ['merge-base', '--is-ancestor', branch, into]).then(
    () => true,
    () => false,
  )
}
