import { existsSync } from 'node:fs'
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { tempDir } from '../test/helpers'
import { GitError, WorktreeManager, branchSlug, git, runSetup, snapshot } from './worktrees'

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
  it("branches from the parent's last commit in a worktree outside the repo, leaving its uncommitted work out", async () => {
    const { repo, worktrees } = await fixture()
    const head = await git(repo, ['rev-parse', 'HEAD'])
    await writeFile(join(repo, 'a.txt'), 'two\n') // changed
    await mkdir(join(repo, 'new'))
    await writeFile(join(repo, 'new', 'b.txt'), 'new\n') // untracked, in an untracked folder

    const tree = await worktrees.create(repo, 'Fix login bug', ID)

    expect(tree.branch).toBe('husshuss/fix-login-bug-3f2a9c1e')
    expect(tree.path).toBe(join(worktrees.root, 'my repo', 'fix-login-bug-3f2a9c1e'))
    expect(tree.repo).toBe(repo)
    expect(tree.base).toBe(head)
    expect(tree.startsFrom).toBe(`${head.slice(0, 7)} first`)
    expect(tree.uncommitted).toBe(2) // each file counts, also inside a new folder
    expect(await git(repo, ['rev-parse', 'HEAD'])).toBe(head) // nothing committed for it
    expect(await git(repo, ['status', '--porcelain'])).toBe(' M a.txt\n?? new/') // the parent's work stays where it was
    expect(await git(repo, ['branch', '--show-current'])).toBe('main')
    expect(await readFile(join(tree.path, 'a.txt'), 'utf8')).toBe('one\n')
    expect(existsSync(join(tree.path, 'new'))).toBe(false)
    expect(await git(tree.path, ['branch', '--show-current'])).toBe(tree.branch)
  })

  it('names every file a discard would lose in full, a changed one first too', async () => {
    const { repo, worktrees } = await fixture()
    const tree = await worktrees.create(repo, 'kid', ID)
    await writeFile(join(tree.path, 'a.txt'), 'changed\n')
    await writeFile(join(tree.path, 'b.txt'), 'new\n')
    expect(await worktrees.unsaved(tree)).toEqual({ commits: 0, files: ['a.txt', 'b.txt'] })
  })

  it('snapshots every file in a folder without touching it, and starts a worktree from the snapshot', async () => {
    const { repo, worktrees } = await fixture()
    const keep = 'refs/husshuss/snapshots/test'
    const clean = await snapshot(repo, keep)
    expect(clean.files).toBe(clean.head) // nothing uncommitted: no snapshot commit
    await writeFile(join(repo, 'a.txt'), 'changed\n')
    await writeFile(join(repo, 'new.txt'), 'new\n')
    await writeFile(join(repo, 'b.txt'), 'b\n')
    await git(repo, ['add', 'b.txt'])
    await git(repo, ['commit', '-qm', 'b'])
    await rm(join(repo, 'b.txt'))
    const status = await git(repo, ['status', '--porcelain'])
    const at = await snapshot(repo, keep)
    expect(await git(repo, ['status', '--porcelain'])).toBe(status) // the folder and its index are as they were
    expect(await git(repo, ['rev-parse', keep])).toBe(at.files)
    await writeFile(join(repo, 'a.txt'), 'later\n')
    const tree = await worktrees.create(repo, 'fork', ID, at)
    expect(await git(tree.path, ['rev-parse', 'HEAD'])).toBe(at.head)
    expect(await readFile(join(tree.path, 'a.txt'), 'utf8')).toBe('changed\n')
    expect(await readFile(join(tree.path, 'new.txt'), 'utf8')).toBe('new\n')
    expect(existsSync(join(tree.path, 'b.txt'))).toBe(false)
    expect(await git(tree.path, ['status', '--porcelain'])).toBe(status)
    // The next snapshot keeps this one from git's garbage collection.
    await writeFile(join(repo, 'a.txt'), 'last\n')
    expect(await git(repo, ['merge-base', '--is-ancestor', at.files, (await snapshot(repo, keep)).files]).then(() => true)).toBe(true)
  })

  it('counts nothing uncommitted when the parent has committed everything', async () => {
    const { repo, worktrees } = await fixture()
    expect((await worktrees.create(repo, 'worker', ID)).uncommitted).toBe(0)
  })

  it("branches a sub-agent from its parent's worktree, not from the main checkout", async () => {
    const { repo, worktrees } = await fixture()
    const parent = await worktrees.create(repo, 'parent', ID)
    await writeFile(join(parent.path, 'c.txt'), 'parent work\n')
    await git(parent.path, ['add', 'c.txt'])
    await git(parent.path, ['commit', '-m', 'parent work'])
    await writeFile(join(parent.path, 'd.txt'), 'not committed\n')

    const child = await worktrees.create(parent.path, 'child', 'aaaaaaaa-0000-0000-0000-000000000000')

    expect(child.repo).toBe(repo) // branches live in the one repository
    expect(child.base).toBe(await git(parent.path, ['rev-parse', 'HEAD']))
    expect(child.startsFrom).toMatch(/^[0-9a-f]{7} parent work$/)
    expect(child.uncommitted).toBe(1)
    expect(await readFile(join(child.path, 'c.txt'), 'utf8')).toBe('parent work\n')
    expect(existsSync(join(child.path, 'd.txt'))).toBe(false)
    expect(await git(repo, ['rev-parse', 'main'])).not.toBe(child.base) // main is untouched
  })

  it('creates worktrees for sub-agents spawned at the same time', async () => {
    const { repo, worktrees } = await fixture()
    await writeFile(join(repo, 'a.txt'), 'two\n')
    const head = await git(repo, ['rev-parse', 'HEAD'])
    const trees = await Promise.all(['one', 'two', 'three'].map((name, i) => worktrees.create(repo, name, `${i}0000000-0000-0000-0000-000000000000`)))
    expect(trees.map((tree) => tree.base)).toEqual([head, head, head])
    expect(await git(repo, ['rev-list', '--count', 'HEAD'])).toBe('1')
    for (const tree of trees) expect(await readFile(join(tree.path, 'a.txt'), 'utf8')).toBe('one\n')
  })

  it('refuses a repository with no commits, committing nothing', async () => {
    const { repo, worktrees } = await fixture(false)
    await writeFile(join(repo, 'a.txt'), 'one\n')
    await expect(worktrees.create(repo, 'worker', ID)).rejects.toThrow('has no commits yet, so there is nothing to start a branch from: commit first')
    expect(await git(repo, ['status', '--porcelain'])).toBe('?? a.txt')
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

  it("starts a session branch from your current commit without committing anything in your checkout", async () => {
    const { repo, worktrees } = await fixture()
    await git(repo, ['checkout', '-q', '-b', 'feature'])
    await mkdir(join(repo, 'app', 'src'), { recursive: true })
    await writeFile(join(repo, 'app', 'src', 'x.txt'), 'x\n')
    await git(repo, ['add', '.'])
    await git(repo, ['commit', '-qm', 'app'])
    await writeFile(join(repo, 'a.txt'), 'mine, uncommitted\n')
    const head = await git(repo, ['rev-parse', 'HEAD'])

    const session = await worktrees.startSession(join(repo, 'app'), ID)

    expect(session).toMatchObject({ repo, branch: 'husshuss/session-3f2a9c1e', base: head, baseBranch: 'feature' })
    expect(session!.directory).toBe(join(session!.path, 'app')) // the folder you picked, inside the worktree
    expect(await git(repo, ['rev-parse', 'HEAD'])).toBe(head) // nothing committed for you
    expect(await git(repo, ['status', '--porcelain'])).toBe(' M a.txt')
    expect(await readFile(join(session!.path, 'a.txt'), 'utf8')).toBe('one\n') // your uncommitted change isn't in it
    expect(await readFile(join(session!.directory, 'src', 'x.txt'), 'utf8')).toBe('x\n')
  })

  it('starts no session branch outside git, or in a repository with no commits', async () => {
    const empty = await fixture(false)
    expect(await empty.worktrees.startSession(empty.repo, ID)).toBeUndefined()
    const dir = await tempDir('not a repo')
    cleanups.push(dir.remove)
    expect(await new WorktreeManager(join(dir.path, 'trees')).startSession(dir.path, ID)).toBeUndefined()
  })

  it("merges the session branch into your checkout, with the session worktree's work in progress", async () => {
    const { repo, worktrees } = await fixture()
    const session = (await worktrees.startSession(repo, ID))!
    await writeFile(join(session.path, 'b.txt'), 'from a worker\n') // left uncommitted, as a sub-agent sharing the folder would
    await writeFile(join(repo, 'mine.txt'), 'untracked, yours\n')

    expect(await worktrees.mergeSession(repo, session.branch, session.path)).toBe(
      `Merged 1 commit from ${session.branch} into main. Uncommitted work in the session was committed first, with these new files: b.txt`,
    )
    expect(await readFile(join(repo, 'b.txt'), 'utf8')).toBe('from a worker\n')
    expect(await git(repo, ['log', '-1', '--format=%s%n%P'])).toMatch(/^HussHuss: merge husshuss\/session-3f2a9c1e\n\w+ \w+$/) // a merge commit
    expect(await git(repo, ['status', '--porcelain'])).toBe('?? mine.txt') // your own files untouched
    expect(await worktrees.mergeSession(repo, session.branch, session.path)).toBe(`main already has everything on ${session.branch}.`)
  })

  it('leaves your checkout as it was when the merge conflicts or would overwrite your changes', async () => {
    const { repo, worktrees } = await fixture()
    const session = (await worktrees.startSession(repo, ID))!
    await writeFile(join(session.path, 'a.txt'), 'session\n')
    await git(session.path, ['commit', '-qam', 'session change'])

    await writeFile(join(repo, 'a.txt'), 'yours, uncommitted\n')
    await expect(worktrees.mergeSession(repo, session.branch, session.path)).rejects.toThrow('would be overwritten')
    expect(await readFile(join(repo, 'a.txt'), 'utf8')).toBe('yours, uncommitted\n')

    await git(repo, ['commit', '-qam', 'your change'])
    const head = await git(repo, ['rev-parse', 'HEAD'])
    const conflict = await worktrees.mergeSession(repo, session.branch, session.path).catch((error: GitError) => error)
    expect(conflict).toBeInstanceOf(GitError)
    expect((conflict as GitError).message).toContain('conflicts in:\na.txt')
    expect(await git(repo, ['rev-parse', 'HEAD'])).toBe(head)
    expect(await git(repo, ['status', '--porcelain'])).toBe('') // the merge was undone
  })

  it('refuses to merge into a checkout with no branch', async () => {
    const { repo, worktrees } = await fixture()
    const session = (await worktrees.startSession(repo, ID))!
    await git(repo, ['checkout', '-q', '--detach'])
    await expect(worktrees.mergeSession(repo, session.branch, session.path)).rejects.toThrow('has no branch checked out')
  })

  it('cleans up after a worktree folder that was deleted by hand', async () => {
    const { repo, worktrees } = await fixture()
    const tree = await worktrees.create(repo, 'worker', ID)
    await rm(tree.path, { recursive: true, force: true }) // inside the test's temp folder
    await worktrees.remove(tree, { into: 'main' })
    expect(await git(repo, ['branch', '--list', tree.branch])).toBe('')
  })
})

describe('WorktreeManager before discarding, and without git', () => {
  it('counts what discarding would lose: commits on no other branch, and changed or untracked files', async () => {
    const { repo, worktrees } = await fixture()
    const tree = await worktrees.create(repo, 'writer', ID)
    expect(await worktrees.unsaved(tree)).toEqual({ commits: 0, files: [] })
    await writeFile(join(tree.path, 'a.txt'), 'two\n')
    await git(tree.path, ['commit', '-qam', 'two'])
    await writeFile(join(tree.path, 'b.txt'), 'new\n')
    expect(await worktrees.unsaved(tree)).toEqual({ commits: 1, files: ['b.txt'] })
    await git(repo, ['branch', 'keep', tree.branch]) // now the commit is on another branch too
    expect((await worktrees.unsaved(tree)).commits).toBe(0)
  })

  it('gives a repository with no commits its files as the first commit, so branches can start', async () => {
    const { repo, worktrees } = await fixture(false)
    await writeFile(join(repo, 'notes.txt'), 'hi\n')
    expect(await worktrees.canBranch(repo)).toBe(false)
    await worktrees.initRepo(repo)
    expect(await worktrees.canBranch(repo)).toBe(true)
    expect(await git(repo, ['log', '--format=%s'])).toBe('Initial commit')
    expect(await git(repo, ['ls-files'])).toBe('notes.txt')
    await worktrees.initRepo(repo) // already set up: nothing more
    expect(await git(repo, ['rev-list', '--count', 'HEAD'])).toBe('1')
  })
})

describe('runSetup', () => {
  async function folders() {
    const dir = await tempDir('setup test')
    cleanups.push(dir.remove)
    const base = await realpath(dir.path)
    const [project, worktree] = [join(base, 'my project'), join(base, 'my worktree')]
    await mkdir(project)
    await mkdir(worktree)
    return { project, worktree }
  }

  it("runs in the worktree, with your project folder in $HUSSHUSS_PROJECT", async () => {
    const { project, worktree } = await folders()
    await writeFile(join(project, '.env'), 'SECRET=1\n')
    await runSetup(worktree, 'cp "$HUSSHUSS_PROJECT/.env" .\npwd > where.txt', project)
    expect(await readFile(join(worktree, '.env'), 'utf8')).toBe('SECRET=1\n')
    expect((await readFile(join(worktree, 'where.txt'), 'utf8')).trim()).toBe(worktree)
  })

  it('fails with the exit code and the end of its output', async () => {
    const { project, worktree } = await folders()
    const lines = Array.from({ length: 30 }, (_, i) => `echo line ${i + 1}`).join('\n')
    const failure = runSetup(worktree, `${lines}\necho broken >&2\nexit 3`, project)
    await expect(failure).rejects.toThrow(`The project's setup script failed with exit code 3, in ${worktree}.\nIts last output:\n`)
    const message = ((await failure.catch((error: Error) => error)) as Error).message
    expect(message).toMatch(/line 30\nbroken$/)
    expect(message).not.toContain('line 15\n') // only the last 15 lines
  })

  it('stops a script that runs too long, with what it started', async () => {
    const { project, worktree } = await folders()
    const started = Date.now()
    await expect(runSetup(worktree, 'sleep 30 & echo $! > child.pid; wait', project, 500)).rejects.toThrow('ran past 1 s and was stopped')
    expect(Date.now() - started).toBeLessThan(10_000)
    const child = Number(await readFile(join(worktree, 'child.pid'), 'utf8'))
    expect(() => process.kill(child, 0)).toThrow() // the background sleep was stopped too
  })
})

describe('WorktreeManager.mergeBranch', () => {
  /** A repo whose `main` and a `worker` branch both change a.txt from 'one'. */
  async function diverged(workerText: string, mainText?: string) {
    const { repo, worktrees } = await fixture()
    await git(repo, ['checkout', '-q', '-b', 'worker'])
    await writeFile(join(repo, 'a.txt'), workerText)
    await git(repo, ['commit', '-q', '-am', 'worker change'])
    await git(repo, ['checkout', '-q', 'main'])
    if (mainText !== undefined) {
      await writeFile(join(repo, 'a.txt'), mainText)
      await git(repo, ['commit', '-q', '-am', 'main change'])
    }
    return { repo, worktrees }
  }

  it('merges with the given message, and says when there is nothing left to merge', async () => {
    const { repo, worktrees } = await diverged('two\n')
    const merged = await worktrees.mergeBranch(repo, 'worker', 'HussHuss: merge worker\n\nCompletion report\nGoal: g', false)
    expect(merged).toEqual({ commit: await git(repo, ['rev-parse', '--short', 'HEAD']), count: 1 })
    expect(await git(repo, ['log', '-1', '--format=%B'])).toBe('HussHuss: merge worker\n\nCompletion report\nGoal: g')
    expect(await git(repo, ['rev-list', '--count', '--merges', 'HEAD'])).toBe('1') // --no-ff: always a merge commit
    expect(await readFile(join(repo, 'a.txt'), 'utf8')).toBe('two\n')
    expect(await worktrees.mergeBranch(repo, 'worker', 'again', false)).toMatchObject({ count: 0 })
  })

  it('refuses while the target has uncommitted changes, merging nothing', async () => {
    const { repo, worktrees } = await diverged('two\n')
    await writeFile(join(repo, 'a.txt'), 'mine\n')
    await expect(worktrees.mergeBranch(repo, 'worker', 'm', false)).rejects.toThrow('has uncommitted changes, so nothing was merged. Commit them first:\n M a.txt')
    expect(await readFile(join(repo, 'a.txt'), 'utf8')).toBe('mine\n')
    expect(await git(repo, ['log', '-1', '--format=%s'])).toBe('first')
  })

  it('undoes a conflicted merge, or leaves it for the parent to resolve', async () => {
    const { repo, worktrees } = await diverged('two\n', 'three\n')
    const head = await git(repo, ['rev-parse', 'HEAD'])
    expect(await worktrees.mergeBranch(repo, 'worker', 'm', false)).toEqual({ conflicts: ['a.txt'] })
    expect(await git(repo, ['rev-parse', 'HEAD'])).toBe(head)
    expect(await git(repo, ['status', '--porcelain'])).toBe('')

    expect(await worktrees.mergeBranch(repo, 'worker', 'HussHuss: merge worker', true)).toEqual({ conflicts: ['a.txt'] })
    expect(await readFile(join(repo, 'a.txt'), 'utf8')).toContain('<<<<<<<')
    await writeFile(join(repo, 'a.txt'), 'two and three\n')
    await git(repo, ['add', 'a.txt'])
    await git(repo, ['commit', '--no-edit'])
    expect(await git(repo, ['log', '-1', '--format=%s'])).toBe('HussHuss: merge worker') // the prepared message
  })
})
