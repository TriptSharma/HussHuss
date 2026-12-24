import { existsSync } from 'node:fs'
import { readdir, realpath } from 'node:fs/promises'
import { join, sep } from 'node:path'
import type { Commit, FileChange, FolderEntry, SessionHistory } from '../core/ui-protocol'
import { git } from './worktrees'

// The sidebar's Files and Git views (T70): only reads, and never takes git's index lock, so an agent's own git isn't in its way.

const read = (dir: string, args: string[]) => git(dir, ['-c', 'core.quotePath=false', '-c', 'log.showSignature=false', ...args], { GIT_OPTIONAL_LOCKS: '0' })

const HIDDEN = new Set(['.git', '.DS_Store'])
const byName = new Intl.Collator(undefined, { numeric: true })

/** What's in each of `folders`, paths from `root` ('' is `root`), subfolders first. One that is gone, or leads outside `root`, is left out. */
export async function listFolders(root: string, folders: string[]): Promise<Record<string, FolderEntry[]>> {
  const top = await realpath(root)
  const lists = await Promise.all(
    folders.map(async (folder): Promise<[string, FolderEntry[]][]> => {
      const path = await realpath(join(top, folder)).catch(() => undefined) // follows symlinks, which may lead outside
      if (!path || (path !== top && !path.startsWith(top + sep))) return []
      const entries = await readdir(path, { withFileTypes: true }).catch(() => undefined)
      if (!entries) return []
      const list = entries.filter((e) => !HIDDEN.has(e.name)).map((e) => ({ name: e.name, folder: e.isDirectory() }))
      return [[folder, list.sort((a, b) => Number(b.folder) - Number(a.folder) || byName.compare(a.name, b.name))]]
    }),
  )
  return Object.fromEntries(lists.flat())
}

/** `git … --name-status` lines: a status letter (R and C with a score), then the path, a rename's new one last. */
const fileChanges = (lines: string[]): FileChange[] =>
  lines.filter(Boolean).map((line) => {
    const [status, ...paths] = line.split('\t')
    return { status: status![0]!, path: paths.at(-1)! }
  })

/** The files in `dir` that differ from the commit `since`, committed or not. A new folder git doesn't track is one path ending in `/`. */
export async function changedSince(dir: string, since: string): Promise<FileChange[]> {
  const [changed, untracked] = await Promise.all([
    read(dir, ['diff', '--name-status', '--relative', since, '--']),
    read(dir, ['ls-files', '--others', '--exclude-standard', '--directory', '--no-empty-directory']),
  ])
  return [...fileChanges(changed.split('\n')), ...untracked.split('\n').filter(Boolean).map((path) => ({ status: 'A', path }))]
}

/**
 * The commit `branch` was created from. git's own log of the branch says; once that has expired (90 days by default),
 * it's the last commit shared with `base`. shortcut: after a merge into `base` that is the branch's tip; store the commit if old sessions matter.
 */
export async function branchStart(dir: string, branch: string, base: string): Promise<string> {
  const moves = await read(dir, ['log', '-g', '--format=%H %gs', `refs/heads/${branch}`, '--'])
  const first = moves.split('\n').at(-1)!
  return first.includes(' branch: Created from') ? first.split(' ')[0]! : read(dir, ['merge-base', branch, base])
}

const COMMIT = '--format=%x1e%H%x1f%P%x1f%an%x1f%ct%x1f%D%x1f%s'
const LIMIT = 200

function commits(log: string): Commit[] {
  return log.split('\x1e').slice(1).map((entry) => {
    const [header, ...files] = entry.split('\n')
    const [hash, parents, author, at, refs, subject] = header!.split('\x1f') as [string, string, string, string, string, string]
    const branches = refs.split(', ').map((ref) => ref.replace(/^HEAD -> /, '')).filter((ref) => ref && ref !== 'HEAD')
    return { hash, parents: parents.split(' ').filter(Boolean), author, at: Number(at) * 1000, branches, subject, files: fileChanges(files) }
  })
}

/**
 * What a session committed since its branch started: the commits on it, on the branches of its sub-agents that still
 * exist, and on whatever is checked out in its worktree, newest first. `project` stands in for a worktree that is gone.
 */
export async function sessionHistory(session: { branch: string; base: string; worktree: string }, project: string, subBranches: string[]): Promise<SessionHistory> {
  const { branch, base: baseBranch, worktree } = session
  const there = existsSync(worktree)
  const dir = there ? worktree : project
  const refs = [branch, ...subBranches].map((name) => `refs/heads/${name}`)
  const existing = (await read(dir, ['for-each-ref', '--format=%(refname)', ...refs])).split('\n').filter((ref) => refs.includes(ref))
  if (!existing.includes(refs[0]!)) throw new Error(`This session's branch, ${branch}, is gone.`)
  const start = await branchStart(dir, branch, baseBranch)
  const tips = [...(there ? ['HEAD'] : []), ...existing]
  const show = ['--decorate-refs=refs/heads/', COMMIT]
  const [log, base, uncommitted, head] = await Promise.all([
    read(dir, ['log', '--topo-order', `--max-count=${LIMIT + 1}`, '--name-status', ...show, ...tips, `^${start}`, '--']),
    read(dir, ['log', '-1', ...show, start, '--']),
    there ? changedSince(dir, 'HEAD') : undefined,
    there ? read(dir, ['rev-parse', 'HEAD']) : undefined,
  ])
  const all = commits(log)
  return { branch, baseBranch, base: commits(base)[0]!, commits: all.slice(0, LIMIT), more: all.length > LIMIT, ...(there && { working: { head: head!, uncommitted: uncommitted! } }) }
}
