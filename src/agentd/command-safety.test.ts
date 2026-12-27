import { execFileSync } from 'node:child_process'
import { mkdir, readdir, readFile, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { tempDir } from '../test/helpers'
import { runCommand } from './command'
import { commandPlan } from './command-safety'

describe.runIf(process.platform === 'darwin')('managed command policy', () => {
  it('auto-approves only exact inspection forms, never shell expressions', () => {
    for (const script of ['ls', 'pwd', 'ls -la', 'cat package.json', 'git status', 'git diff'])
      expect(commandPlan(script).approval, script).toBe(false)
    for (const script of ['pwd\nls', 'pwd; echo extra', 'ls | head', 'ls > output', 'ls $(pwd)', 'ls ../', 'cat .env',
      'git -c foo=bar status', 'git push', 'git diff --ext-diff', 'npm test', 'npm install', 'rm -rf build', 'sh -c pwd'])
      expect(commandPlan(script).approval, script).toBe(true)
    expect(() => commandPlan('sudo true')).toThrow('Privilege')
  })

  it('grants network access to only the explicitly approved invocation', async () => {
    const server = createServer(socket => socket.end())
    const dir = await tempDir('sandbox network')
    try {
      await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Expected a TCP port')
      const cwd = await realpath(dir.path)
      const plan = commandPlan(`/usr/bin/nc -vz -w 1 127.0.0.1 ${address.port}`)
      const run = (network = false) => runCommand({ ...plan, network }, cwd, new AbortController().signal, () => {}, 5)
      await expect(run()).rejects.toThrow(/not permitted|permission denied/i)
      await expect(run(true)).resolves.toContain('Exit 0')
      await expect(run()).rejects.toThrow(/not permitted|permission denied/i)
    } finally {
      server.close()
      await dir.remove()
    }
  })

  it('reads linked-worktree metadata without granting access to the main checkout', async () => {
    const dir = await tempDir('command worktree')
    try {
      const root = await realpath(dir.path)
      const repo = join(root, 'main')
      const cwd = join(root, 'session')
      const git = (...args: string[]) => execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo })
      await mkdir(repo)
      git('init', '-q')
      git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'initial', '--allow-empty', '--no-gpg-sign')
      git('worktree', 'add', '-q', '--detach', cwd)
      await writeFile(join(repo, 'private'), 'private')
      await writeFile(join(cwd, 'package.json'), '{"scripts":{"test":"echo tested"}}')
      const run = (script: string) => runCommand(commandPlan(script), cwd, new AbortController().signal, () => {}, 5, repo)
      expect(await run('git status --short')).toContain('?? package.json')
      expect(await run('cat package.json')).toContain('tested')
      await expect(run('cat ../main/private')).rejects.toThrow(/not permitted|permission denied/i)
      await expect(run('echo bad > ../main/.git/config')).rejects.toThrow(/not permitted|permission denied/i)
    } finally {
      await dir.remove()
    }
  })

  it('commits, branches and merges in its own worktree, with git config, hooks and other worktrees locked', async () => {
    const dir = await tempDir('command commits')
    try {
      const root = await realpath(dir.path)
      const [home, repo, cwd] = [join(root, 'home'), join(root, 'main'), join(root, 'session')]
      await mkdir(home)
      await mkdir(repo)
      await writeFile(join(home, '.gitconfig'), '[user]\n\tname = Ada Example\n\temail = ada@example.invalid\n') // the sandbox can't read it
      vi.stubEnv('HOME', home)
      const git = (...args: string[]) => execFileSync('/usr/bin/git', args, { cwd: repo, encoding: 'utf8' })
      git('init', '-q', '-b', 'main')
      await writeFile(join(repo, '.npmrc'), 'save-exact=true\n')
      await utimes(join(repo, '.npmrc'), 1, 1) // older than the index, as in any real checkout
      git('add', '-A')
      git('commit', '-qm', 'one', '--no-gpg-sign')
      git('worktree', 'add', '-q', '-b', 'session', cwd)
      git('worktree', 'add', '-q', '-b', 'other', join(root, 'other'))
      await rm(join(repo, '.git/hooks'), { recursive: true, force: true })
      await utimes(join(cwd, '.npmrc'), 1, 1) // same content, new time: git reads it again, which the sandbox refuses
      const run = (script: string, path = cwd) => runCommand(commandPlan(script), path, new AbortController().signal, () => {}, 10, repo)

      expect(await run('git status --short')).toBe('Exit 0')
      await run('echo a > a && git add -A && git commit -qm two && git rebase -q main && git branch experimental main')
      await run('git checkout -qb topic && echo b > b && git add -A && git commit -qm three && git checkout -q session && git merge -q --no-ff -m four topic')
      expect(git('log', '--format=%s %an', '--topo-order', 'session')).toBe('four Ada Example\nthree Ada Example\ntwo Ada Example\none Ada Example\n')
      expect(git('branch', '--list', 'experimental')).toContain('experimental')
      expect(git('status', '--short')).toBe('')
      await run('echo c > c && git add -A && git commit -qm five', repo) // a writer without a worktree of its own

      const config = await readFile(join(repo, '.git/config'), 'utf8')
      const own = '"$(git rev-parse --absolute-git-dir)"'
      const shared = '"$(git rev-parse --git-common-dir)"'
      for (const path of ['commondir', 'gitdir', 'config.worktree', 'CONFIG.WORKTREE'].map((name) => `${own}/${name}`)
        .concat(['config', 'config.lock', 'config.worktree', 'HEAD', 'index', 'worktrees/other/HEAD', 'worktrees/other/index'].map((name) => `${shared}/${name}`), '.git'))
        await expect(run(`echo x > ${path}`), path).rejects.toThrow(/not permitted/i)
      for (const script of [`mkdir ${shared}/hooks`, `mkdir ${shared}/worktrees/new`, `mv ${own} "$TMPDIR/own"`, `ln ${shared}/config alias`, `ln -s ${shared}/config link; echo x >> link`, 'git config core.hooksPath x'])
        await expect(run(script), script).rejects.toThrow(/not permitted/i)
      for (const name of ['config', 'config.worktree']) await expect(run(`echo x > .git/${name}`, repo), name).rejects.toThrow(/not permitted/i)
      await expect(run('mkdir .git/hooks', repo)).rejects.toThrow(/not permitted/i)
      expect(await readFile(join(repo, '.git/config'), 'utf8')).toBe(config)
      expect((await readdir(join(repo, '.git/worktrees'))).sort()).toEqual(['other', 'session'])
    } finally {
      vi.unstubAllEnvs()
      await dir.remove()
    }
  })

  it('runs in a private home and confines child processes, symlinks and Git', async () => {
    const dir = await tempDir('command safety')
    try {
      const root = await realpath(dir.path)
      const cwd = join(root, 'sample (workspace)')
      await mkdir(cwd)
      const run = (script: string, path = cwd) => runCommand(commandPlan(script), path, new AbortController().signal, () => {}, 5)
      await expect(run('pwd', homedir())).rejects.toThrow('dedicated project')
      await writeFile(join(root, 'outside'), 'private')
      await symlink('../outside', join(cwd, 'package.json'))
      for (const name of ['.env', '.ENV.local', '.npmrc', 'gemini-api-key', 'credential.pem'])
        await writeFile(join(cwd, name), 'private')

      execFileSync('/usr/bin/git', ['init', '-q'], { cwd })
      for (const script of ['pwd', 'ls -la', 'git status --short', 'git diff']) expect(await run(script)).toContain('Exit 0')
      expect(await run('echo ok > allowed; echo temp > "$TMPDIR/file"; cat allowed "$HOME/file"')).toBe('Exit 0\nok\ntemp\n')
      expect(await run("cat <<'EOF'\nfrom a heredoc\nEOF")).toBe('Exit 0\nfrom a heredoc\n')
      for (const script of ['cat package.json', 'cat .env', 'cat .ENV.local', 'cat .npmrc', 'cat gemini-api-key', 'cat credential.pem', 'cat ../outside', 'echo no > ../outside',
        'echo no > package.json', 'ln ../outside alias && cat alias', '/bin/sh -c "echo no > ../outside"', 'echo no > .git/config', 'env /usr/bin/sudo -n true'])
        await expect(run(script), script).rejects.toThrow(/not permitted|permission denied/i)
      expect(await readFile(join(root, 'outside'), 'utf8')).toBe('private')
      await writeFile(join(cwd, 'package-test.json'), '{"scripts":{"test":"echo tested"}}')
      await symlink('package-test.json', join(cwd, 'test-link'))
      expect(await run('cat test-link')).toContain('tested')
      expect(await run('sleep 20 & echo foreground')).toContain('foreground')
    } finally {
      await dir.remove()
    }
  })
})
