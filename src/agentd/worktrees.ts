import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdir } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { basename, join, resolve, sep } from 'node:path'
import { APP_NAME } from '../core/identity'
import { cleanEnvironment } from '../core/tmux/tmux'
import { missingToolError, toolCommand } from '../core/tools/current'
import type { Snapshot } from './store'

// Git worktrees for agents that change files (DESIGN.md §6): each gets its own branch, named
// `husshuss/<agent-name>-<short-id>`, in a worktree under agentd's folder rather than in the repo.

export interface Worktree {
  /** The repository's main checkout, where branches are created and deleted. */
  repo: string
  path: string
  branch: string
  /** The commit the branch started from: the parent's last commit. */
  base: string
  /** Where the agent runs: the place in the worktree of the folder it was made from, which may be a subfolder of the repository. */
  directory: string
}

/** A main agent's session branch: where its sub-agents' work collects until you merge it. */
export interface SessionBranch extends Worktree {
  /** The branch checked out in your folder when the session started, or `HEAD` when none was. */
  baseBranch: string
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

/** git's own error, or, when git couldn't start at all, which tool is missing and where HussHuss looked. */
function gitError(args: string[], error: { code?: string | number | null; message: string }, stderr: string): Error {
  return error.code === 'ENOENT' && !stderr ? missingToolError('git') : new GitError(args, stderr || error.message)
}

/** Runs git in `cwd` with agentd's clean environment and resolves with its stdout, less the end's newline: a space at the start is part of `status`'s first line. */
export function git(cwd: string, args: string[], env: Record<string, string> = {}): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile(toolCommand('git'), args, { cwd, env: { ...cleanEnvironment(), ...env }, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => (error ? reject(gitError(args, error, stderr)) : resolve(stdout.trimEnd()))),
  )
}

/** Who git records for agentd's own commits, so they don't depend on your git config. */
const AGENTD_AUTHOR = { GIT_AUTHOR_NAME: APP_NAME, GIT_AUTHOR_EMAIL: 'agentd@localhost', GIT_COMMITTER_NAME: APP_NAME, GIT_COMMITTER_EMAIL: 'agentd@localhost' }

/**
 * Every file in the worktree at `path` as it is now, untracked ones too (not ignored ones), without
 * changing anything there: `files` is a commit of them on top of `head`, or `head` itself when nothing is
 * uncommitted. `keep` names a ref, one per agent, that keeps its snapshots from git's garbage collection.
 */
export async function snapshot(path: string, keep: string): Promise<Snapshot> {
  const gitDir = await git(path, ['rev-parse', '--absolute-git-dir'])
  const index = { GIT_INDEX_FILE: join(gitDir, `${keep.replaceAll('/', '-')}.index`) }
  await copyFile(join(gitDir, 'index'), index.GIT_INDEX_FILE).catch(() => undefined) // git's own index: only changed files get hashed again
  await git(path, ['add', '--all'], index)
  const tree = await git(path, ['write-tree'], index)
  const head = await git(path, ['rev-parse', 'HEAD'])
  if (tree === (await git(path, ['rev-parse', 'HEAD^{tree}']))) return { head, files: head }
  const previous = await git(path, ['rev-parse', '--verify', '--quiet', keep]).catch(() => '')
  const files = await git(path, ['commit-tree', tree, '-p', head, ...(previous ? ['-p', previous] : []), '-m', `${APP_NAME}: files at a message`], AGENTD_AUTHOR)
  await git(path, ['update-ref', keep, files])
  return { head, files }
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

  /** Whether `dir` is in one of these worktrees, rather than in your own checkout. */
  holds(dir: string): boolean {
    return resolve(dir).startsWith(resolve(this.root) + sep)
  }

  /**
   * A branch from the last commit in `from` (the parent's folder), in a new worktree. Nothing is
   * committed for it, so what the parent hasn't committed stays out of the branch: `uncommitted`
   * counts those files, and `startsFrom` names the commit (short hash and subject).
   */
  async create(from: string, agentName: string, agentID: string, at?: Snapshot): Promise<Worktree & { startsFrom: string; uncommitted: number }> {
    const repo = await mainCheckout(from)
    if (!(await hasCommit(from))) throw new GitError(['worktree', 'add'], `${from} has no commits yet, so there is nothing to start a branch from: commit first`)
    const worktree = await this.serial(repo, () => this.add(repo, from, agentName, agentID, at))
    const startsFrom = await git(from, ['log', '-1', '--format=%h %s', worktree.base])
    const status = await git(from, ['status', '--porcelain', '--untracked-files=all'])
    return { ...worktree, startsFrom, uncommitted: status ? status.split('\n').length : 0 }
  }

  /**
   * The session branch for a main agent started in `folder` (DESIGN.md §6): a branch and worktree from
   * the commit checked out there. Nothing is committed in `folder`, since that's your own checkout.
   * Undefined when the folder isn't in a git repository with at least one commit.
   */
  async startSession(folder: string, agentID: string, at?: Snapshot): Promise<SessionBranch | undefined> {
    if (!(await hasCommit(folder))) return undefined // also outside git
    const baseBranch = await git(folder, ['symbolic-ref', '--short', '-q', 'HEAD']).catch(() => 'HEAD') // detached
    const repo = await mainCheckout(folder)
    const worktree = await this.serial(repo, () => this.add(repo, folder, 'session', agentID, at))
    return { ...worktree, baseBranch }
  }

  /**
   * Merges a session branch into whatever is checked out in `folder` (your checkout), after committing
   * any work in progress in the session's worktree. On a conflict the merge is undone, so your
   * checkout is as it was, and the error names the files.
   */
  async mergeSession(folder: string, branch: string, worktree: string): Promise<string> {
    const repo = await mainCheckout(folder)
    return this.serial(repo, async () => {
      const added = existsSync(worktree) ? await commitWorkInProgress(worktree, `${APP_NAME}: work in progress before merging ${branch}`) : []
      const target = await git(folder, ['symbolic-ref', '--short', '-q', 'HEAD']).catch(() => {
        throw new GitError(['merge', branch], `${folder} has no branch checked out; check out the branch to merge into`)
      })
      const count = Number(await git(folder, ['rev-list', '--count', `HEAD..${branch}`]))
      if (count === 0) return `${target} already has everything on ${branch}.`
      try {
        await git(folder, ['merge', '--no-ff', '--no-edit', '-m', `${APP_NAME}: merge ${branch}`, branch])
      } catch (error) {
        const conflicts = await git(folder, ['diff', '--name-only', '--diff-filter=U'])
        if (await hasRef(folder, 'MERGE_HEAD')) await git(folder, ['merge', '--abort']) // your checkout goes back as it was
        if (!conflicts) throw error // git refused, e.g. your uncommitted changes would be overwritten
        throw new GitError(['merge', branch], `merging ${branch} into ${target} conflicts in:\n${conflicts}\nNothing was changed. To merge it by hand: git merge ${branch}`)
      }
      const merged = `Merged ${count} commit${count === 1 ? '' : 's'} from ${branch} into ${target}.`
      // Named, so a stray build file or secret that .gitignore misses doesn't slip in unnoticed.
      return added.length ? `${merged} Uncommitted work in the session was committed first, with these new files: ${added.join(', ')}` : merged
    })
  }

  /**
   * Merges a sub-agent's `branch` into the branch checked out in `folder` (its parent's worktree), with
   * `message` as the merge commit's message. Refuses while `folder` has uncommitted changes to tracked
   * files: undoing a conflicted merge may not restore them. On a conflict the merge is undone, unless
   * `keepConflicts`, which leaves it in progress for the parent to resolve.
   */
  async mergeBranch(folder: string, branch: string, message: string, keepConflicts: boolean): Promise<{ commit: string; count: number } | { conflicts: string[] }> {
    const repo = await mainCheckout(folder)
    return this.serial(repo, async () => {
      const changed = await git(folder, ['status', '--porcelain', '--untracked-files=no'])
      if (changed) throw new GitError(['merge', branch], `${folder} has uncommitted changes, so nothing was merged. Commit them first:\n${changed}`)
      const count = Number(await git(folder, ['rev-list', '--count', `HEAD..${branch}`]))
      if (count > 0) {
        try {
          await git(folder, ['merge', '--no-ff', '-m', message, branch])
        } catch (error) {
          const conflicts = await git(folder, ['diff', '--name-only', '--diff-filter=U'])
          if (!conflicts) throw error // git refused, e.g. an untracked file would be overwritten
          if (!keepConflicts) await git(folder, ['merge', '--abort'])
          return { conflicts: conflicts.split('\n') }
        }
      }
      return { commit: await git(folder, ['rev-parse', '--short', 'HEAD']), count }
    })
  }

  /**
   * The files that would conflict if `branch` were merged into `into`, from any folder of the repository,
   * without touching a worktree: `git merge-tree` works on commits alone. Empty when it merges cleanly;
   * undefined when this git is older than 2.38 and can't tell.
   */
  conflicts(folder: string, into: string, branch: string): Promise<string[] | undefined> {
    const args = ['merge-tree', '--write-tree', '--name-only', '--no-messages', into, branch]
    return new Promise((resolve, reject) =>
      execFile(toolCommand('git'), args, { cwd: folder, env: cleanEnvironment() }, (error, stdout, stderr) => {
        if (!error) return resolve([])
        // Exit 1: conflicts, listed after the merged tree's id. Anything else from an older git: its usage error.
        if (error.code === 1 && stdout) return resolve(stdout.trim().split('\n').slice(1).filter(Boolean))
        if (/usage: git merge-tree|unknown option/.test(stderr)) return resolve(undefined)
        reject(gitError(args, error, stderr))
      }),
    )
  }

  /** A new branch and worktree from `from`'s HEAD, or from a snapshot `at`: its commit, with its uncommitted files as they were. */
  private async add(repo: string, from: string, name: string, agentID: string, at?: Snapshot): Promise<Worktree> {
    const prefix = await git(from, ['rev-parse', '--show-prefix'])
    const base = at?.head ?? (await git(from, ['rev-parse', 'HEAD']))
    const leaf = `${branchSlug(name)}-${agentID.replaceAll('-', '').slice(0, 8)}`
    const branch = `${APP_NAME.toLowerCase()}/${leaf}`
    const path = join(this.root, basename(repo), leaf)
    await mkdir(join(this.root, basename(repo)), { recursive: true })
    await git(repo, ['worktree', 'add', '-b', branch, path, base])
    if (at && at.files !== at.head) await git(path, ['restore', `--source=${at.files}`, '--worktree', '--', ':/']) // uncommitted, as they were
    const directory = resolve(path, prefix) // resolve drops git's trailing slash
    await mkdir(directory, { recursive: true }) // missing when nothing in it is committed
    return { repo, path, branch, base, directory }
  }

  /**
   * Removes the worktree and deletes its branch. With `into`, only once the branch is merged into
   * that branch and the worktree has nothing uncommitted; with `discard`, whatever it holds.
   */
  async remove(worktree: Pick<Worktree, 'repo' | 'path' | 'branch'>, options: { into: string } | { discard: true }): Promise<void> {
    const { repo, path, branch } = worktree
    const discard = 'discard' in options
    return this.serial(repo, async () => {
      if (!discard && !(await isMerged(repo, branch, options.into))) throw new GitError(['branch', '-d', branch], `${branch} is not merged into ${options.into}`)
      if (existsSync(path)) {
        try {
          await git(repo, ['worktree', 'remove', ...(discard ? ['--force'] : []), path]) // git refuses a worktree with changes
        } catch (error) {
          // A git command still running in the worktree can refill its admin folder after git emptied it. The folder is gone by then: prune the rest.
          if (existsSync(path) || !String(error).includes('Directory not empty')) throw error
          await new Promise((resolve) => setTimeout(resolve, 200))
          await git(repo, ['worktree', 'prune'])
        }
      } else await git(repo, ['worktree', 'prune']) // its folder was deleted by hand
      await git(repo, ['branch', '-D', branch]) // merged, checked above, or discarded
    })
  }

  /** What discarding the worktree would lose: commits on no other branch, and the files changed or untracked in its folder. */
  async unsaved({ repo, path, branch }: Pick<Worktree, 'repo' | 'path' | 'branch'>): Promise<{ commits: number; files: string[] }> {
    const commits = Number(await git(repo, ['rev-list', '--count', branch, '--not', `--exclude=${branch}`, '--branches']))
    const status = existsSync(path) ? await git(path, ['status', '--porcelain']) : ''
    return { commits, files: status.split('\n').filter(Boolean).map((line) => line.slice(3)) }
  }

  /** Whether `folder` has a commit to start a session branch from: it is in a git repository with at least one commit. */
  canBranch(folder: string): Promise<boolean> {
    return hasCommit(folder)
  }

  /** Makes `folder` ready for a session branch: `git init` if it isn't in a repository, then its files as the first commit if there is none. */
  async initRepo(folder: string): Promise<void> {
    const inRepo = await git(folder, ['rev-parse', '--is-inside-work-tree']).then(
      () => true,
      () => false,
    )
    if (!inRepo) await git(folder, ['init', '-q'])
    if (await hasCommit(folder)) return
    await git(folder, ['add', '--all'])
    await git(folder, ['commit', '-q', '--allow-empty', '-m', 'Initial commit'])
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
export async function mainCheckout(dir: string): Promise<string> {
  const list = await git(dir, ['worktree', 'list', '--porcelain']).catch((error: GitError) => {
    throw new GitError(error.args, `${dir} is not in a git repository`)
  })
  return list.split('\n', 1)[0]!.slice('worktree '.length) // the main checkout comes first
}

const hasRef = (dir: string, ref: string): Promise<boolean> =>
  git(dir, ['rev-parse', '--verify', '--quiet', ref]).then(
    () => true,
    () => false,
  )
const hasCommit = (dir: string) => hasRef(dir, 'HEAD')

/** Commits everything uncommitted in `dir`, and resolves with the new (untracked) files and folders it added. */
async function commitWorkInProgress(dir: string, message: string): Promise<string[]> {
  const status = await git(dir, ['status', '--porcelain'])
  if (!status) return []
  await git(dir, ['add', '--all'])
  // --no-verify: a checkpoint, not the agent's own commit, so the project's hooks don't get a say.
  await git(dir, ['commit', '--no-verify', '-m', message])
  return status
    .split('\n')
    .filter((line) => line.startsWith('?? '))
    .map((line) => line.slice(3))
}

/** The env var that tells a setup script where your project folder is, e.g. to copy `.env` from it. */
export const PROJECT_ENV = 'HUSSHUSS_PROJECT'

/**
 * Runs a project's setup script in `directory`, a new worktree's folder for the project, before its
 * agent starts: a new worktree has only committed files, so dependencies and `.env` files are missing.
 * It runs in your login shell, so the PATH from your profile applies. Rejects with the end of its
 * output when it fails or runs past `timeoutMs`.
 */
export function runSetup(directory: string, script: string, project: string, timeoutMs = 600_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const shell = userInfo().shell || '/bin/zsh'
    // detached: its own process group, so a timeout also stops what it started (npm and the like).
    const child = spawn(shell, ['-l', '-c', script], { cwd: directory, env: { ...cleanEnvironment(), [PROJECT_ENV]: project }, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    let output = ''
    const keep = (chunk: Buffer) => (output = (output + chunk.toString()).slice(-4000))
    child.stdout.on('data', keep)
    child.stderr.on('data', keep)
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try {
        process.kill(-child.pid!, 'SIGTERM')
      } catch {
        // already gone
      }
    }, timeoutMs)
    child.on('error', (error) => (clearTimeout(timer), reject(error)))
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0 && !timedOut) return resolve()
      const how = timedOut ? `ran past ${Math.round(timeoutMs / 1000)} s and was stopped` : `failed with exit code ${code}`
      const tail = output.trim().split('\n').slice(-15).join('\n')
      reject(new Error(`The project's setup script ${how}, in ${directory}.${tail ? `\nIts last output:\n${tail}` : ''}`))
    })
  })
}

/** Whether `branch` is fully merged into `into`. */
function isMerged(repo: string, branch: string, into: string): Promise<boolean> {
  return git(repo, ['merge-base', '--is-ancestor', branch, into]).then(
    () => true,
    () => false,
  )
}
