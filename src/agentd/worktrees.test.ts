import { existsSync } from 'node:fs'
import { readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { tempDir } from '../test/helpers'
import { WorktreeManager, branchSlug, git } from './worktrees'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

/** A repository on `main` with git identity of its own, and an empty folder for worktrees. */
async function fixture(commit = true) {
  const dir = await tempDir('worktree test')
  cleanups.push(dir.remove)
  const base = await realpath(dir.path) // git reports /private/var/..., not /var/...
  const repo = join(base, 'my repo')
  await git(base, ['init', '-b', 'main', repo])
  for (const setting of [['user.name', 'Test'], ['user.email', 'test@example.com'], ['commit.gpgsign', 'false']]) await git(repo, ['config', ...setting])
  if (commit) {
    await writeFile(join(repo, 'a.txt'), 'one\n')
    await git(repo, ['add', 'a.txt'])
    await git(repo, ['commit', '-m', 'first'])
  }
  return { repo, worktrees: new WorktreeManager(join(base, 'Application Support', 'worktrees')) }
}

const ID = '3f2a9c1e-7b44-4d0e-9a6f-0c1d2e3f4a5b'

describe('branchSlug', () => {
  it('turns any agent name into one valid branch component', () => {
    expect(branchSlug('Fix login bug')).toBe('fix-login-bug')
    expect(branchSlug('  ..weird//name:*?~^ ')).toBe('weird-name')
    expect(branchSlug('a..b.lock')).toBe('a.b')
    expect(branchSlug('日本語')).toBe('agent')
  })
})

describe('WorktreeManager', () => {
  it("commits the parent's work in progress, then branches from it in a worktree outside the repo", async () => {
    const { repo, worktrees } = await fixture()
    await writeFile(join(repo, 'a.txt'), 'two\n') // changed
    await writeFile(join(repo, 'b.txt'), 'new\n') // untracked

    const tree = await worktrees.create(repo, 'Fix login bug', ID)

    expect(tree.branch).toBe('husshuss/fix-login-bug-3f2a9c1e')
    expect(tree.path).toBe(join(worktrees.root, 'my repo', 'fix-login-bug-3f2a9c1e'))
    expect(tree.repo).toBe(repo)
    expect(await git(repo, ['status', '--porcelain'])).toBe('') // nothing left uncommitted
    expect(await git(repo, ['log', '-1', '--format=%s'])).toBe('HussHuss: work in progress before starting Fix login bug')
    expect(await git(repo, ['branch', '--show-current'])).toBe('main') // the parent stays on its branch
    expect(tree.base).toBe(await git(repo, ['rev-parse', 'HEAD']))
    expect(await readFile(join(tree.path, 'a.txt'), 'utf8')).toBe('two\n')
    expect(await readFile(join(tree.path, 'b.txt'), 'utf8')).toBe('new\n')
    expect(await git(tree.path, ['branch', '--show-current'])).toBe(tree.branch)
  })

  it('makes no commit when the parent has nothing uncommitted', async () => {
    const { repo, worktrees } = await fixture()
    const head = await git(repo, ['rev-parse', 'HEAD'])
    const tree = await worktrees.create(repo, 'worker', ID)
    expect(tree.base).toBe(head)
    expect(await git(repo, ['rev-list', '--count', 'HEAD'])).toBe('1')
  })

  it("branches a sub-agent from its parent's worktree, not from the main checkout", async () => {
    const { repo, worktrees } = await fixture()
    const parent = await worktrees.create(repo, 'parent', ID)
    await writeFile(join(parent.path, 'c.txt'), 'parent work\n')

    const child = await worktrees.create(parent.path, 'child', 'aaaaaaaa-0000-0000-0000-000000000000')

    expect(child.repo).toBe(repo) // branches live in the one repository
    expect(child.base).toBe(await git(parent.path, ['rev-parse', 'HEAD']))
    expect(await git(parent.path, ['log', '-1', '--format=%s'])).toBe('HussHuss: work in progress before starting child')
    expect(await readFile(join(child.path, 'c.txt'), 'utf8')).toBe('parent work\n')
    expect(await git(repo, ['rev-parse', 'main'])).not.toBe(child.base) // main is untouched
  })

  it('creates worktrees for sub-agents spawned at the same time', async () => {
    const { repo, worktrees } = await fixture()
    await writeFile(join(repo, 'a.txt'), 'two\n')
    const trees = await Promise.all(['one', 'two', 'three'].map((name, i) => worktrees.create(repo, name, `${i}0000000-0000-0000-0000-000000000000`)))
    expect(new Set(trees.map((tree) => tree.base)).size).toBe(1) // one work-in-progress commit, the base of all three
    expect(await git(repo, ['rev-list', '--count', 'HEAD'])).toBe('2')
    for (const tree of trees) expect(await readFile(join(tree.path, 'a.txt'), 'utf8')).toBe('two\n')
  })

  it('makes the first commit in a repository that has none', async () => {
    const { repo, worktrees } = await fixture(false)
    await writeFile(join(repo, 'a.txt'), 'one\n')
    const tree = await worktrees.create(repo, 'worker', ID)
    expect(await readFile(join(tree.path, 'a.txt'), 'utf8')).toBe('one\n')
  })

  it('says so when the folder is not in a git repository', async () => {
    const dir = await tempDir('not a repo')
    cleanups.push(dir.remove)
    await expect(new WorktreeManager(join(dir.path, 'trees')).create(dir.path, 'worker', ID)).rejects.toThrow('is not in a git repository')
  })

  it('removes a worktree and its branch only once the branch is merged', async () => {
    const { repo, worktrees } = await fixture()
    const tree = await worktrees.create(repo, 'worker', ID)
    await writeFile(join(tree.path, 'a.txt'), 'worker\n')
    await git(tree.path, ['commit', '-am', 'work'])

    await expect(worktrees.remove(tree, { into: 'main' })).rejects.toThrow('is not merged into main')
    expect(existsSync(tree.path)).toBe(true)

    await git(repo, ['merge', '--ff-only', tree.branch])
    await worktrees.remove(tree, { into: 'main' })
    expect(existsSync(tree.path)).toBe(false)
    expect(await git(repo, ['branch', '--list', tree.branch])).toBe('')
  })

  it('keeps a merged worktree that has uncommitted changes, unless discarded', async () => {
    const { repo, worktrees } = await fixture()
    const tree = await worktrees.create(repo, 'worker', ID)
    await writeFile(join(tree.path, 'scratch.txt'), 'not committed\n')

    await expect(worktrees.remove(tree, { into: 'main' })).rejects.toThrow()
    expect(existsSync(join(tree.path, 'scratch.txt'))).toBe(true)

    await worktrees.remove(tree, { discard: true })
    expect(existsSync(tree.path)).toBe(false)
    expect(await git(repo, ['branch', '--list', tree.branch])).toBe('')
  })

  it('cleans up after a worktree folder that was deleted by hand', async () => {
    const { repo, worktrees } = await fixture()
    const tree = await worktrees.create(repo, 'worker', ID)
    await rm(tree.path, { recursive: true, force: true }) // inside the test's temp folder
    await worktrees.remove(tree, { into: 'main' })
    expect(await git(repo, ['branch', '--list', tree.branch])).toBe('')
  })
})
