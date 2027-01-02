import { existsSync } from 'node:fs'
import { chmod, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { FakeAgentAdapter } from '../core/agent/fake'
import type { LaunchConfig } from '../core/agent/interface'
import { locateTool, setCurrentTools, toolSearchPath } from '../core/tools/current'
import type { ToolReport } from '../core/tools/types'
import { UiClient } from '../core/ui-client'
import type { AgentInfo, Entry } from '../core/ui-protocol'
import { callControl } from '../mcp/server'
import { tempDir, waitUntil } from '../test/helpers'
import { Agentd } from './daemon'
import { githubPlan, repositoryOf } from './github'
import { Store } from './store'
import { WorktreeManager, git } from './worktrees'

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

it('takes only github.com remotes', () => {
  for (const url of ['https://github.com/me/repo.git', 'https://github.com/me/repo', 'https://token@github.com/me/repo.git', 'git@github.com:me/repo.git', 'ssh://git@github.com/me/repo'])
    expect(repositoryOf(url)).toBe('me/repo')
  for (const url of ['https://github.com.evil.test/me/repo', 'https://evil.test/github.com/me/repo', 'https://evil.test/@github.com/me/repo', '/tmp/me/repo', 'git@gitlab.com:me/repo.git', '']) expect(repositoryOf(url)).toBeUndefined()
})

/** A project whose GitHub is local: ssh runs in a folder with a bare me/repo.git, and gh is a script that records its calls. */
async function fixture() {
  const dir = await tempDir('github')
  cleanups.push(dir.remove)
  const base = await realpath(dir.path)
  const repo = join(base, 'repo')
  const remote = join(base, 'hub', 'me', 'repo.git')
  const bin = join(base, 'bin')
  await mkdir(bin)
  await git(base, ['init', '-b', 'main', repo])
  await git(base, ['init', '--bare', '-b', 'main', remote])
  const ssh = join(bin, 'fake-ssh')
  await writeFile(ssh, `#!/bin/sh\ncd '${join(base, 'hub')}' && for last; do :; done; eval "$last"\n`)
  await chmod(ssh, 0o755)
  const hooks = join(base, 'hooks')
  await mkdir(hooks)
  await writeFile(join(hooks, 'pre-push'), `#!/bin/sh\ntouch '${join(base, 'hook-ran')}'\n`)
  await chmod(join(hooks, 'pre-push'), 0o755)
  for (const setting of [['user.name', 'Test'], ['user.email', 'test@example.com'], ['commit.gpgsign', 'false'], ['core.sshCommand', `'${ssh}'`], ['ssh.variant', 'ssh'], ['core.hooksPath', hooks]]) await git(repo, ['config', ...setting])
  await git(repo, ['remote', 'add', 'origin', 'git@github.com:me/repo.git'])
  await git(repo, ['commit', '--allow-empty', '-m', 'first'])
  setCurrentTools({ tools: { git: { path: locateTool('git')! } }, agentPath: `${bin}:${toolSearchPath()}` } as unknown as ToolReport)
  cleanups.push(() => setCurrentTools(undefined))
  const calls = async () => (existsSync(join(base, 'calls')) ? (await readFile(join(base, 'calls'), 'utf8')).trim().split('\n') : [])
  /** What gh answers by path; PUT and POST calls are recorded. */
  const gh = async (answers: Record<string, unknown>) => {
    const cases = Object.entries(answers).map(([path, answer], i) => `  '${path}') cat '${join(bin, `${i}.json`)}';;`)
    await Promise.all(Object.values(answers).map((answer, i) => writeFile(join(bin, `${i}.json`), JSON.stringify(answer))))
    await writeFile(join(bin, 'gh'), `#!/bin/sh\n[ "$5" = --method ] && printf '%s\\n' "$*" >> '${join(base, 'calls')}'\ncase "$4" in\n${cases.join('\n')}\n  *) echo "gh: Not Found (HTTP 404)" >&2; exit 1;;\nesac\n`)
    await chmod(join(bin, 'gh'), 0o755)
  }
  return { base, repo, remote, gh, calls }
}

it('merges only the commit on the card, and refuses a pull request that is closed, a draft or in conflict', async () => {
  const { repo, gh, calls } = await fixture()
  const pull = { state: 'open', draft: false, merged: false, mergeable: true, mergeable_state: 'unstable', title: 'Fix', html_url: 'u', head: { label: 'me:x', sha: 'abc123' }, base: { ref: 'main' }, commits: 2, changed_files: 3 }
  const plan = (args: object) => githubPlan(repo, repo, { action: 'merge_pull_request', number: 4, ...args })
  await gh({ 'repos/me/repo/pulls/4': pull, 'repos/me/repo/pulls/4/merge': { sha: 'def456' } })
  const squash = await plan({ method: 'squash' })
  expect(squash.summary).toBe(`to squash-merge pull request #4 "Fix" into main on me/repo (GitHub doesn't call it ready: unstable)`)
  expect(squash.details).toMatchObject({ commit: 'abc123', commits: 2, method: 'squash' })
  expect(await calls()).toEqual([])
  expect(await squash.run()).toContain('Merged pull request #4 into main on me/repo as def456')
  expect(await calls()).toEqual(['api --hostname github.com repos/me/repo/pulls/4/merge --method PUT -f sha=abc123 -f merge_method=squash'])
  for (const [change, why] of [[{ merged: true }, 'already merged'], [{ state: 'closed' }, 'closed'], [{ draft: true }, 'a draft'], [{ mergeable: false }, 'conflicts with main']] as const) {
    await gh({ 'repos/me/repo/pulls/4': { ...pull, ...change } })
    await expect(plan({})).rejects.toThrow(why)
  }
  for (const number of ['4', 0, 1.5, '4/../5']) await expect(plan({ number })).rejects.toThrow('number')
  await expect(plan({ method: 'force' })).rejects.toThrow('method must be')
  await expect(plan({ number: 5 })).rejects.toThrow('Not Found')
  await expect(githubPlan(repo, repo, { action: 'delete' })).rejects.toThrow('action must be')
})

it('pushes and opens a pull request only once allowed, every time, for main agents that can write', async () => {
  const { base, repo, remote, gh, calls } = await fixture()
  const tokens = new Map<string, string>()
  class TokenFake extends FakeAgentAdapter {
    override launch(config: LaunchConfig) {
      tokens.set(config.name, config.agentToken)
      return super.launch(config)
    }
  }
  const control = join(base, 'control.sock')
  const fake = new TokenFake(undefined, (token, tool, args) => callControl(control, { token, tool, args }))
  const store = Store.open(':memory:')
  const daemon = new Agentd({ adapters: { fake }, store, stamp: 'test', onQuit: () => {}, worktrees: new WorktreeManager(join(base, 'trees')) })
  await daemon.listen(join(base, 'ui.sock'), control)
  const events: Entry[] = []
  const client = await UiClient.connect(join(base, 'ui.sock'), { agents() {}, backlog() {}, closed() {}, entry: (_, entry) => events.push(entry) })
  cleanups.push(async () => {
    client.close()
    await daemon.close()
    store.close()
  })
  const launch = async (name: string, readOnly: boolean) => {
    const info = (await client.call({ type: 'launch', kind: 'fake', name, workingDirectory: repo, readOnly })) as AgentInfo
    await client.call({ type: 'watch', agent: info.id })
    return info
  }
  const cards = () => events.flatMap(({ event }) => (event.type === 'request' ? [event.request] : []))
  const results = () => events.flatMap(({ event }) => (event.type === 'toolCallFinished' ? [event.result] : []))
  const lead = await launch('lead', false)
  const branch = lead.sessionBranch!
  const onRemote = () => git(remote, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).catch(() => undefined)
  /** Calls github, answers its card, and gives the result. */
  const github = async (args: object, answer?: 'allow' | 'deny', meanwhile?: () => Promise<unknown>) => {
    const before = [cards().length, results().length] as const
    await client.call({ type: 'send', agent: lead.id, text: 'call github ' + JSON.stringify(args) })
    if (answer) {
      await waitUntil('card', () => cards().length > before[0])
      await meanwhile?.()
      await client.call({ type: 'respond', agent: lead.id, request: cards().at(-1)!.id, answer: { type: answer } })
    }
    await waitUntil('result', () => results().length > before[1])
    return results().at(-1)!
  }

  await git(lead.workingDirectory, ['commit', '--allow-empty', '-m', 'work'])
  const commit = await git(lead.workingDirectory, ['rev-parse', 'HEAD'])
  // Neither "Allow all this session" nor a grant for the tool itself answers the card.
  await client.call({ type: 'allowTools', agent: lead.id, tools: ['*', 'github', 'run_command'] })

  expect(await github({ action: 'push' }, 'deny')).toMatchObject({ isError: true })
  expect(cards().at(-1)!.kind).toMatchObject({ tool: 'github', everyTime: true, summary: `to push ${branch} (2 new commits) to me/repo` })
  expect(await onRemote()).toBeUndefined()

  const title = { action: 'create_pull_request', title: '@Fix', body: 'Why' }
  await gh({ 'repos/me/repo': { default_branch: 'main' }, 'repos/me/repo/pulls': { number: 7, html_url: 'https://github.com/me/repo/pull/7' } })
  expect((await github(title)).output).toContain('push first')

  // What is pushed is the commit on the card, though the branch moved meanwhile. No hook runs.
  expect((await github({ action: 'push' }, 'allow', () => git(lead.workingDirectory, ['commit', '--allow-empty', '-m', 'sneaked in']))).output).toContain(`Pushed ${commit}`)
  expect(await onRemote()).toBe(commit)
  expect(existsSync(join(base, 'hook-ran'))).toBe(false)
  expect((await github(title)).output).toContain("doesn't have your last commit")

  await git(lead.workingDirectory, ['reset', '--hard', commit])
  expect((await github(title, 'allow')).output).toBe('Opened pull request #7: https://github.com/me/repo/pull/7')
  expect(await calls()).toEqual([`api --hostname github.com repos/me/repo/pulls --method POST -f title=@Fix -f body=Why -f head=${branch} -f base=main`])

  // A rewritten branch isn't forced.
  await git(lead.workingDirectory, ['commit', '--amend', '--allow-empty', '-m', 'rewritten'])
  expect(await github({ action: 'push' }, 'allow')).toMatchObject({ isError: true })
  expect(await onRemote()).toBe(commit)

  await launch('reader', true)
  const call = (who: string, tool: string, args: Record<string, unknown>) => callControl(control, { token: tokens.get(who)!, tool, args })
  await call('lead', 'spawn_agent', { task: 'reply ok', name: 'writer' })
  for (const [who, has] of [['lead', true], ['reader', false], ['writer', false]] as const) {
    expect((await call(who, 'tools', {})).text.includes('"name":"github"')).toBe(has)
    if (!has) expect(await call(who, 'github', { action: 'push' })).toMatchObject({ isError: true, text: expect.stringContaining('main agents') })
  }
})
