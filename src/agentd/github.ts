import { execFile } from 'node:child_process'
import { toolCommand } from '../core/tools/current'
import { cleanEnvironment } from '../core/tmux/tmux'
import { git } from './worktrees'

// Push, open a pull request and merge one, for an agent, with the user's own GitHub login. agentd runs these
// itself: the command sandbox keeps every login out. Each is fixed to what the user's card shows (DESIGN.md §4.5).

export interface GithubPlan {
  /** Completes "Allow github …?". */
  summary: string
  details: Record<string, unknown>
  run(): Promise<string>
}

const MERGE_METHODS = ['merge', 'squash', 'rebase'] as const

/** `owner/name` of a github.com remote: https, ssh:// or git@ form. */
export function repositoryOf(url: string): string | undefined {
  return /^(?:https:\/\/(?:[^/@]+@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(url)?.[1]
}

function run(command: string, args: string[], cwd: string): Promise<string> {
  const { SSH_AUTH_SOCK } = process.env
  const env = { ...cleanEnvironment(), ...(SSH_AUTH_SOCK && { SSH_AUTH_SOCK }), GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' }
  return new Promise((resolve, reject) =>
    execFile(command, args, { cwd, env, timeout: 300_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout.trim())
      if (error.code === 'ENOENT' && command === 'gh')
        return reject(new Error("The GitHub CLI (gh) isn't installed, and pull requests need it. Ask the user to run `brew install gh`, then `gh auth login`, in their own terminal."))
      const why = error.killed ? 'It timed out, so check on GitHub whether it happened.' : stderr.trim() || error.message
      reject(new Error(`GitHub refused or couldn't be reached: ${why.replace(/\/\/[^/@\s]+@/g, '//')}`)) // a remote's URL may hold a token
    }),
  )
}

const text = (value: unknown, name: string): string => {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`github needs ${name}`)
  return value.trim()
}

/**
 * Checks the call and says what it would do. `project`: the user's checkout, whose git config the sandbox
 * can't change; `folder`: where the agent works, for its branch.
 */
export async function githubPlan(project: string, folder: string, args: Record<string, unknown>): Promise<GithubPlan> {
  const urls = (await git(project, ['remote', 'get-url', '--push', '--all', 'origin']).catch(() => '')).split('\n')
  const repository = urls.length === 1 && repositoryOf(urls[0]!)
  if (!repository) throw new Error('This project needs one `origin` remote, on github.com.')
  const api = async (path: string, ...options: string[]) => JSON.parse(await run('gh', ['api', '--hostname', 'github.com', `repos/${repository}${path}`, ...options], project))

  if (args.action === 'merge_pull_request') {
    const { number } = args
    if (!Number.isInteger(number) || (number as number) < 1) throw new Error('github needs the pull request number')
    const method = (args.method ?? 'merge') as (typeof MERGE_METHODS)[number]
    if (!MERGE_METHODS.includes(method)) throw new Error(`method must be one of: ${MERGE_METHODS.join(', ')}`)
    const pull = await api(`/pulls/${number}`)
    if (pull.merged) throw new Error(`Pull request #${number} is already merged.`)
    if (pull.state !== 'open' || pull.draft) throw new Error(`Pull request #${number} is ${pull.draft ? 'a draft' : 'closed'}.`)
    if (pull.mergeable === false) throw new Error(`Pull request #${number} conflicts with ${pull.base.ref}. Merge ${pull.base.ref} into its branch, resolve the conflicts and push first.`)
    const state = pull.mergeable_state === 'clean' ? '' : ` (GitHub doesn't call it ready: ${pull.mergeable_state})`
    return {
      summary: `to ${method === 'merge' ? '' : `${method}-`}merge pull request #${number} "${pull.title}" into ${pull.base.ref} on ${repository}${state}`,
      details: { repository, pull_request: pull.html_url, title: pull.title, from: pull.head.label, into: pull.base.ref, commit: pull.head.sha, commits: pull.commits, changed_files: pull.changed_files, method, github_state: pull.mergeable_state },
      // `sha`: GitHub refuses if the branch has moved since the card.
      run: async () => {
        const merged = await api(`/pulls/${number}/merge`, '--method', 'PUT', '-f', `sha=${pull.head.sha}`, '-f', `merge_method=${method}`)
        return `Merged pull request #${number} into ${pull.base.ref} on ${repository} as ${merged.sha}. The user's own checkout doesn't have it until they pull.`
      },
    }
  }

  const branch = await git(folder, ['symbolic-ref', '--short', '-q', 'HEAD']).catch(() => {
    throw new Error('Your folder has no branch checked out.')
  })
  const commit = await git(project, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`])
  if (args.action === 'push') {
    const unpushed = [commit, '--not', '--remotes=origin']
    const count = Number(await git(project, ['rev-list', '--count', ...unpushed]))
    return {
      summary: `to push ${branch} (${count} new ${count === 1 ? 'commit' : 'commits'}) to ${repository}`,
      details: { repository, branch, commit, new_commits: (await git(project, ['log', '--format=%h %s', '--max-count=50', ...unpushed])).split('\n').filter(Boolean) },
      // The commit, not the branch, which the agent can still move. No hooks: core.hooksPath may be a folder of the
      // project, such as .husky, whose scripts the agent can change and would run here outside the sandbox.
      run: async () => {
        await run(toolCommand('git'), ['-c', 'core.hooksPath=/dev/null', 'push', '--recurse-submodules=no', 'origin', `${commit}:refs/heads/${branch}`], project)
        return `Pushed ${commit} to ${branch} on ${repository}.`
      },
    }
  }
  if (args.action === 'create_pull_request') {
    const title = text(args.title, 'a title')
    const body = text(args.body, 'a body')
    const base = args.base === undefined ? ((await api('')).default_branch as string) : text(args.base, 'a base branch')
    const pushed = (await run(toolCommand('git'), ['ls-remote', 'origin', `refs/heads/${branch}`], project)).split('\t')[0]
    if (pushed !== commit) throw new Error(`${branch} on GitHub ${pushed ? "doesn't have your last commit" : "isn't there yet"}: push first.`)
    return {
      summary: `to open a pull request "${title}" from ${branch} into ${base} on ${repository}`,
      details: { repository, from: branch, into: base, commit, title, body },
      run: async () => {
        // -f, not -F, which would read a file for a value that starts with @.
        const pull = await api('/pulls', '--method', 'POST', '-f', `title=${title}`, '-f', `body=${body}`, '-f', `head=${branch}`, '-f', `base=${base}`)
        return `Opened pull request #${pull.number}: ${pull.html_url}`
      },
    }
  }
  throw new Error('action must be one of: push, create_pull_request, merge_pull_request')
}
