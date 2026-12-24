import { mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { tempDir } from '../test/helpers'
import { branchStart, changedSince, listFolders, sessionHistory } from './session-files'
import { WorktreeManager, git } from './worktrees'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

/** A session started from the second commit on `main`, and a way to commit files in a folder. */
async function fixture() {
  const dir = await tempDir('history')
  cleanups.push(dir.remove)
  const top = await realpath(dir.path)
  const repo = join(top, 'repo')
  await git(top, ['init', '-b', 'main', repo])
  for (const setting of [['user.name', 'Test'], ['user.email', 'test@example.com'], ['commit.gpgsign', 'false']]) await git(repo, ['config', ...setting])
  const commit = async (folder: string, subject: string, files: Record<string, string>) => {
    for (const [name, text] of Object.entries(files)) await writeFile(join(folder, name), text)
    await git(folder, ['add', '--all'])
    await git(folder, ['commit', '-qm', subject])
    return git(folder, ['rev-parse', 'HEAD'])
  }
  await commit(repo, 'first', { 'a.txt': 'a\n' })
  const start = await commit(repo, 'second', { 'b.txt': 'b\n' })
  const worktrees = new WorktreeManager(join(top, 'worktrees'))
  const { branch, path } = (await worktrees.startSession(repo, '11111111-0000'))!
  const history = (subs: string[] = []) => sessionHistory({ branch, base: 'main', worktree: path }, repo, subs)
  return { top, repo, worktrees, commit, start, branch, path, history }
}

it('lists the commits since the session started, its sub-agents’ too, with the files of each', async () => {
  const { repo, worktrees, commit, start, branch, path, history } = await fixture()
  expect(await history()).toMatchObject({ branch, baseBranch: 'main', base: { hash: start, subject: 'second' }, commits: [], more: false, working: { head: start, uncommitted: [] } })

  const one = await commit(path, 'lead one', { 'a.txt': 'changed\n', 'naïve name.txt': 'n\n' })
  const sub = await worktrees.create(path, 'kid', '22222222-0000')
  const kid = await commit(sub.path, 'kid work', { 'kid.txt': 'k\n' })
  await git(path, ['mv', 'b.txt', 'c.txt'])
  const two = await commit(path, 'lead two', {})
  await commit(repo, 'yours, later', { 'later.txt': 'l\n' }) // on main after the session started: not the session's
  await writeFile(join(path, 'a.txt'), 'again\n')
  await mkdir(join(path, 'new'))
  await writeFile(join(path, 'new', 'x.txt'), 'x\n')

  const open = await history([sub.branch, 'husshuss/deleted-by-hand'])
  expect(open.base).toMatchObject({ hash: start, subject: 'second', files: [] })
  expect(open.commits.map((c) => c.hash).sort()).toEqual([one, two, kid].sort())
  expect(open.commits.at(-1)).toMatchObject({ hash: one, parents: [start], author: 'Test', subject: 'lead one', files: [{ status: 'M', path: 'a.txt' }, { status: 'A', path: 'naïve name.txt' }] })
  expect(open.commits.find((c) => c.hash === two)).toMatchObject({ branches: [branch], files: [{ status: 'R', path: 'c.txt' }] })
  expect(open.commits.find((c) => c.hash === kid)).toMatchObject({ branches: [sub.branch], parents: [one] })
  expect(open.working).toEqual({ head: two, uncommitted: [{ status: 'M', path: 'a.txt' }, { status: 'A', path: 'new/' }] })

  // Merged into main, the session still starts where it did, and shows what it committed.
  await git(path, ['checkout', '--', 'a.txt'])
  await worktrees.mergeBranch(path, sub.branch, 'Merge kid', false)
  await worktrees.mergeSession(repo, branch, path)
  const merged = await history()
  expect(merged.base.hash).toBe(start)
  expect(merged.commits.map((c) => c.subject)).toEqual(expect.arrayContaining(['lead one', 'lead two', 'kid work', 'Merge kid']))
  expect(merged.commits.find((c) => c.subject === 'Merge kid')).toMatchObject({ parents: [two, kid], files: [] })
})

it('shows commits on another branch the agent checked out, and outlives the worktree', async () => {
  const { repo, commit, start, branch, path, history } = await fixture()
  await git(path, ['checkout', '-qb', 'feature'])
  await commit(path, 'on feature', { 'f.txt': 'f\n' })
  expect((await history()).commits).toMatchObject([{ subject: 'on feature', branches: ['feature'] }])
  await git(path, ['checkout', '-q', branch])
  const kept = await commit(path, 'kept', { 'k.txt': 'k\n' })
  await git(repo, ['worktree', 'remove', path])
  const gone = await history()
  expect(gone).toMatchObject({ base: { hash: start }, commits: [{ hash: kept }] })
  expect(gone.working).toBeUndefined()
  await git(repo, ['branch', '-D', branch])
  await expect(history()).rejects.toThrow(`${branch}, is gone`)
})

it('falls back to the last shared commit once git’s log of the branch has expired', async () => {
  const { start, commit, branch, path } = await fixture()
  await commit(path, 'one', { 'one.txt': '1\n' })
  await git(path, ['reflog', 'expire', '--expire=now', '--all'])
  expect(await branchStart(path, branch, 'main')).toBe(start)
})

it('lists only what was asked for inside the folder, and what changed there', async () => {
  const { top, commit, start, path } = await fixture()
  await mkdir(join(path, 'src'))
  await commit(path, 'src', { 'src/file10.ts': '10', 'src/file2.ts': '2', Zed: 'z' })
  await symlink(top, join(path, 'outside'))
  await rm(join(path, 'b.txt'))
  const names = (list?: { name: string; folder: boolean }[]) => list?.map((e) => (e.folder ? `${e.name}/` : e.name))
  const listed = await listFolders(path, ['', 'src', 'missing', '..', 'outside', '../..', 'a.txt'])
  expect(Object.keys(listed)).toEqual(['', 'src'])
  expect(names(listed[''])).toEqual(['src/', 'a.txt', 'outside', 'Zed']) // no .git
  expect(names(listed.src)).toEqual(['file2.ts', 'file10.ts'])
  // Paths are from the folder asked about, also when that is a subfolder of the repository.
  expect(await changedSince(join(path, 'src'), start)).toEqual([{ status: 'A', path: 'file10.ts' }, { status: 'A', path: 'file2.ts' }])
  expect(await changedSince(path, start)).toEqual(expect.arrayContaining([{ status: 'D', path: 'b.txt' }, { status: 'A', path: 'outside' }]))
})
