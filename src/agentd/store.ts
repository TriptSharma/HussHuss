import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { AgentKind, AgentStatus, SessionRef } from '../core/agent/interface'
import { TOOL_NAMES, type ToolName } from '../core/tools/types'
import type { Entry, SearchHit, SpawnReason, TaskInfo, TaskSize, TaskStatus } from '../core/ui-protocol'

// agentd's store (DESIGN.md §5): SQLite through Node's built-in node:sqlite, so the app ships no
// native modules. The store is the source of truth; tmux only holds running processes.

/** Each entry runs once, in order, in its own transaction; `PRAGMA user_version` counts those applied. Never edit one that has shipped: add another. */
const MIGRATIONS = [
  `
  CREATE TABLE project (
    id TEXT PRIMARY KEY,
    path TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    is_git INTEGER NOT NULL DEFAULT 0,
    setup_script TEXT,
    review_required INTEGER NOT NULL DEFAULT 0,
    proof_required INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE session (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES project(id),
    main_agent_id TEXT,
    base_branch TEXT,
    session_branch TEXT,
    worktree_path TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE agent (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES session(id),
    parent_id TEXT REFERENCES agent(id),
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    status TEXT NOT NULL,
    writes INTEGER NOT NULL DEFAULT 1,
    depth INTEGER NOT NULL DEFAULT 0,
    branch TEXT,
    worktree_path TEXT,
    tmux_window TEXT,
    cli_session_ref TEXT, -- SessionRef as JSON
    token_hash TEXT, -- sha256 of the control-socket token; the token itself is never stored
    created_at INTEGER NOT NULL
  );
  CREATE INDEX agent_session ON agent(session_id);
  CREATE TABLE conversation (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES agent(id),
    forked_from_conversation_id TEXT REFERENCES conversation(id),
    forked_at_message_id TEXT -- the adapter's MessageID the fork was cut at
  );
  CREATE INDEX conversation_agent ON conversation(agent_id);
  CREATE TABLE message (
    conversation_id TEXT NOT NULL REFERENCES conversation(id),
    seq INTEGER NOT NULL,
    author TEXT NOT NULL, -- me, agent, parent, system
    content_json TEXT NOT NULL, -- one agent event with its answer, as the UI protocol's Entry without status
    status TEXT NOT NULL, -- the agent's status after this event
    created_at INTEGER NOT NULL,
    PRIMARY KEY (conversation_id, seq)
  );
  CREATE TABLE request (
    agent_id TEXT NOT NULL REFERENCES agent(id),
    id TEXT NOT NULL, -- the adapter's RequestID: unique per agent only
    kind TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL, -- open, answered, closed (answered in the pane, or withdrawn)
    answer_json TEXT,
    created_at INTEGER NOT NULL,
    answered_at INTEGER,
    PRIMARY KEY (agent_id, id)
  );
  CREATE TABLE task (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES session(id),
    title TEXT NOT NULL,
    assignee_agent_id TEXT REFERENCES agent(id),
    status TEXT NOT NULL, -- todo, inProgress, inReview, merged, failed
    branch TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX task_session ON task(session_id);
  `,
  // Sub-agent results held for a busy agent until its turn ends, as JSON [[sub-agent id, text], ...].
  `ALTER TABLE agent ADD COLUMN unread_json TEXT`,
  // Where the agent runs: a main agent with a session branch runs in its worktree, not the project folder.
  `ALTER TABLE agent ADD COLUMN working_directory TEXT`,
  // Completion reports from submit_work (T26); the latest one per agent counts.
  `
  CREATE TABLE report (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES agent(id),
    task_id TEXT REFERENCES task(id),
    goal TEXT NOT NULL,
    approach TEXT NOT NULL,
    assumptions_json TEXT NOT NULL, -- [{text, verdict?}]: verdict accepted or rejected, set in review (T28)
    proof_json TEXT, -- proof of completion (T43)
    submitted_at INTEGER NOT NULL
  );
  CREATE INDEX report_agent ON report(agent_id);
  `,
  // Merges of a sub-agent's branch into its parent's with merge_agent (T27).
  `
  CREATE TABLE merge (
    id TEXT PRIMARY KEY,
    child_agent_id TEXT NOT NULL REFERENCES agent(id),
    target_branch TEXT NOT NULL,
    status TEXT NOT NULL, -- merged, conflict, pendingReview or rejected (changes requested in review)
    reviewer TEXT NOT NULL, -- parent, or me when review is on (T28)
    commit_sha TEXT, -- the merge commit
    created_at INTEGER NOT NULL
  );
  CREATE INDEX merge_child ON merge(child_agent_id);
  `,
  // Review (T28): an agent's own review setting, and for a merge that waits for the user, who asked for it, with which report, and their feedback.
  `
  ALTER TABLE agent ADD COLUMN review_required INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE merge ADD COLUMN by_agent_id TEXT REFERENCES agent(id);
  ALTER TABLE merge ADD COLUMN report_id TEXT REFERENCES report(id);
  ALTER TABLE merge ADD COLUMN feedback TEXT;
  `,
  // The task tools (T33): a task's notes, the tasks it waits for, and when it last changed. Statuses are todo, inProgress, done and failed.
  `
  ALTER TABLE task ADD COLUMN notes TEXT;
  ALTER TABLE task ADD COLUMN blocked_by_json TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE task ADD COLUMN updated_at INTEGER;
  `,
  // The files in a worktree agent's folder as each of its messages finished, so a fork in a new worktree starts from them.
  `
  CREATE TABLE snapshot (
    agent_id TEXT NOT NULL REFERENCES agent(id),
    message_id TEXT NOT NULL,
    head TEXT NOT NULL, -- the commit checked out
    files TEXT NOT NULL, -- a commit of every file, uncommitted ones too; head when there were none
    PRIMARY KEY (agent_id, message_id)
  );
  `,
  // The tools you allowed for the whole session, so their permission requests are answered for you; ["*"] is every tool.
  `ALTER TABLE session ADD COLUMN allowed_tools_json TEXT NOT NULL DEFAULT '[]'`,
  // When each task first went inProgress, and when it ended done or failed, for its time (T61).
  `
  ALTER TABLE task ADD COLUMN started_at INTEGER;
  ALTER TABLE task ADD COLUMN finished_at INTEGER;
  `,
  // How big each task was judged to be, and why a sub-agent got it (T62).
  `
  ALTER TABLE task ADD COLUMN size TEXT;
  ALTER TABLE task ADD COLUMN reason TEXT;
  `,
  // The model it runs, when one was picked for it (T63).
  `ALTER TABLE agent ADD COLUMN model TEXT`,
  // App-wide settings, one value per key (I1): the tool paths you set, as `tool_override.<tool>`.
  `
  CREATE TABLE app_setting (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  `,
  // Handoffs. `previous_session` and `previous_model` are what a fork at a message from before one starts from.
  `CREATE TABLE handoff (
    id INTEGER PRIMARY KEY, agent TEXT NOT NULL REFERENCES agent(id), task TEXT NOT NULL REFERENCES task(id),
    previous TEXT NOT NULL, current TEXT NOT NULL, trigger TEXT NOT NULL, at INTEGER NOT NULL, boundary INTEGER NOT NULL,
    previous_session TEXT NOT NULL, previous_model TEXT
  );
  CREATE INDEX handoff_agent ON handoff(agent, id);`,
  `ALTER TABLE handoff ADD COLUMN strategy TEXT;
   ALTER TABLE handoff ADD COLUMN estimate INTEGER;
   ALTER TABLE handoff ADD COLUMN checkpoint_boundary INTEGER NOT NULL DEFAULT 0;
   CREATE TABLE task_checkpoint (
     task TEXT PRIMARY KEY REFERENCES task(id), agent TEXT NOT NULL REFERENCES agent(id),
     summary TEXT NOT NULL, boundary INTEGER NOT NULL
   );`,
  // The effort picked for an agent, and handoffs with no task: a chat switched to another CLI's model. SQLite can't drop a NOT NULL, so the table is rebuilt.
  `ALTER TABLE agent ADD COLUMN effort TEXT;
   CREATE TABLE handoff_rebuilt (
     id INTEGER PRIMARY KEY, agent TEXT NOT NULL REFERENCES agent(id), task TEXT REFERENCES task(id),
     previous TEXT NOT NULL, current TEXT NOT NULL, trigger TEXT NOT NULL, at INTEGER NOT NULL, boundary INTEGER NOT NULL,
     previous_session TEXT NOT NULL, previous_model TEXT,
     strategy TEXT, estimate INTEGER, checkpoint_boundary INTEGER NOT NULL DEFAULT 0, previous_effort TEXT
   );
   INSERT INTO handoff_rebuilt (id, agent, task, previous, current, trigger, at, boundary, previous_session, previous_model, strategy, estimate, checkpoint_boundary)
     SELECT id, agent, task, previous, current, trigger, at, boundary, previous_session, previous_model, strategy, estimate, checkpoint_boundary FROM handoff;
   DROP TABLE handoff;
   ALTER TABLE handoff_rebuilt RENAME TO handoff;
   CREATE INDEX handoff_agent ON handoff(agent, id);`,
]

/** The files in an agent's folder at one of its messages: the commit checked out, and a commit of every file then. */
export interface Snapshot {
  head: string
  files: string
}

export interface NewAgent {
  id: string
  kind: AgentKind
  name: string
  /** Where it runs. */
  workingDirectory: string
  /** For a main agent: the folder you picked, when it differs from `workingDirectory`. A project row is shared by every session started in it. */
  project?: string
  /** For a main agent in a git repository: its session branch (T23). */
  sessionBranch?: SessionBranchRow
  /** For a writing sub-agent: its own branch and worktree (T24). */
  worktree?: WorktreeRow
  readOnly: boolean
  /** The model and effort picked for it, when not its CLI's defaults (T63, T69). */
  model?: string
  effort?: string
  tmuxWindow?: string
  sessionRef: SessionRef
  token: string
  /** Set for a sub-agent: it joins its parent's session, one level deeper. */
  parentID?: string
  /** For a fork (T30): the agent it was forked from, the message it was cut at (none before the first), and the entries it starts with. */
  fork?: { agent: string; message?: string; entries: Entry[] }
}

export interface WorktreeRow {
  branch: string
  /** The worktree's root. */
  path: string
}

export interface SessionBranchRow {
  /** The branch checked out in the project folder when the session started. */
  base: string
  branch: string
  /** The session worktree's root. */
  worktree: string
}

/** A worker's completion report (`submit_work`). */
export interface Report {
  id: string
  goal: string
  approach: string
  /** Each decision it made without being told; the reviewer accepts or rejects each one (T28). */
  assumptions: { text: string; verdict?: 'accepted' | 'rejected' }[]
  submittedAt: number
}

export const TASK_STATUSES: readonly TaskStatus[] = ['todo', 'inProgress', 'done', 'failed']
/** A task in a session's list (T33): any agent in the session can read and change it. */
export type Task = TaskInfo

/** About 120 characters of `text` around the first match of `query`, on one line. */
function snippet(text: string, query: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  const start = Math.max(0, flat.toLowerCase().indexOf(query.toLowerCase()) - 40)
  return (start > 0 ? '…' : '') + flat.slice(start, start + 120) + (start + 120 < flat.length ? '…' : '')
}

export type MergeStatus = 'merged' | 'conflict' | 'pendingReview' | 'rejected'

/** A merge waiting for the user's review: whose branch, into which branch, asked for by which agent, with which report. */
export interface PendingMerge {
  id: string
  child: string
  targetBranch: string
  by: string
  report: string
}

/** One merge_agent attempt: into which branch, how it went, and the merge commit when it went through. */
export interface Merge {
  targetBranch: string
  status: MergeStatus
  commit?: string
}

/** An agent as the store has it: the token only as its hash. */
export type StoredAgent = Omit<NewAgent, 'token' | 'project' | 'fork'> & { project: string; status: AgentStatus; tokenHash: string; unread: [string, string][]; review: boolean; allowed: string[]; forkedFrom?: string }

export class Store {
  private constructor(private readonly db: DatabaseSync) { }

  /** Opens (or creates) the database at `path` and brings its schema up to date. `:memory:` for tests. */
  static open(path: string): Store {
    const db = new DatabaseSync(path)
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000')
    const store = new Store(db)
    const { user_version: applied } = db.prepare('PRAGMA user_version').get() as { user_version: number }
    if (applied > MIGRATIONS.length) throw new Error(`the store is from a newer HussHuss (schema ${applied}, this build knows ${MIGRATIONS.length})`)
    for (let version = applied; version < MIGRATIONS.length; version++) {
      store.transaction(() => {
        db.exec(MIGRATIONS[version]!)
        db.exec(`PRAGMA user_version = ${version + 1}`)
      })
    }
    return store
  }

  close(): void {
    this.db.close()
  }

  /** Records a newly launched agent and its conversation. A main agent also gets its project (found by path) and a new session. */
  addAgent(agent: NewAgent): void {
    const now = Date.now()
    this.transaction(() => {
      let session: string
      let depth = 0
      if (agent.parentID) {
        const parent = this.db.prepare('SELECT session_id, depth FROM agent WHERE id = ?').get(agent.parentID) as { session_id: string; depth: number }
        session = parent.session_id
        depth = parent.depth + 1
      } else {
        const folder = agent.project ?? agent.workingDirectory
        this.db
          .prepare('INSERT INTO project (id, path, name, is_git) VALUES (?, ?, ?, ?) ON CONFLICT (path) DO NOTHING')
          .run(randomUUID(), folder, basename(folder), existsSync(join(folder, '.git')) ? 1 : 0)
        const { id: project } = this.db.prepare('SELECT id FROM project WHERE path = ?').get(folder) as { id: string }
        session = randomUUID()
        const branch = agent.sessionBranch
        this.db
          .prepare('INSERT INTO session (id, project_id, main_agent_id, base_branch, session_branch, worktree_path, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(session, project, agent.id, branch?.base ?? null, branch?.branch ?? null, branch?.worktree ?? null, now)
      }
      this.db
        .prepare(
          `INSERT INTO agent (id, session_id, parent_id, depth, kind, name, status, writes, working_directory, branch, worktree_path, tmux_window, cli_session_ref, token_hash, created_at, model, effort)
           VALUES (?, ?, ?, ?, ?, ?, 'idle', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          agent.id,
          session,
          agent.parentID ?? null,
          depth,
          agent.kind,
          agent.name,
          agent.readOnly ? 0 : 1,
          agent.workingDirectory,
          agent.worktree?.branch ?? null,
          agent.worktree?.path ?? null,
          agent.tmuxWindow ?? null,
          JSON.stringify(agent.sessionRef),
          createHash('sha256').update(agent.token).digest('hex'),
          now,
          agent.model ?? null,
          agent.effort ?? null,
        )
      const conversation = randomUUID()
      const { fork } = agent
      this.db
        .prepare('INSERT INTO conversation (id, agent_id, forked_from_conversation_id, forked_at_message_id) VALUES (?, ?, ?, ?)')
        .run(conversation, agent.id, fork ? this.conversation(fork.agent) : null, fork?.message ?? null)
      for (const entry of fork?.entries ?? []) this.record(agent.id, conversation, entry, now)
    })
  }

  /** The agent's current conversation. */
  private conversation(agent: string): string {
    return (this.db.prepare('SELECT id FROM conversation WHERE agent_id = ? ORDER BY rowid DESC LIMIT 1').get(agent) as { id: string }).id
  }

  setStatus(agent: string, status: AgentStatus): void {
    this.db.prepare('UPDATE agent SET status = ? WHERE id = ?').run(status, agent)
  }

  setModel(agent: string, model: string, effort?: string): void {
    this.db.prepare('UPDATE agent SET model = ?, effort = ? WHERE id = ?').run(model, effort ?? null, agent)
  }

  /** An ended agent running again in a new process: its new window, session ref and token. */
  resumed(agent: string, { tmuxWindow, sessionRef, token }: { tmuxWindow?: string; sessionRef: SessionRef; token: string }): void {
    this.db
      .prepare("UPDATE agent SET status = 'idle', tmux_window = ?, cli_session_ref = ?, token_hash = ? WHERE id = ?")
      .run(tmuxWindow ?? null, JSON.stringify(sessionRef), createHash('sha256').update(token).digest('hex'), agent)
  }

  /** The setup script of the project in folder `project`, which runs in each of its new worktrees; '' when it has none. */
  setupScript(project: string): string {
    const row = this.db.prepare('SELECT setup_script FROM project WHERE path = ?').get(project) as { setup_script: string | null } | undefined
    return row?.setup_script ?? ''
  }

  setSetupScript(project: string, script: string): void {
    this.db.prepare('UPDATE project SET setup_script = ? WHERE path = ?').run(script.trim() ? script : null, project)
  }

  /** The tool paths you set in HussHuss (I1), used ahead of anything found. */
  toolOverrides(): Partial<Record<ToolName, string>> {
    const rows = this.db.prepare("SELECT key, value FROM app_setting WHERE key LIKE 'tool_override.%'").all() as { key: string; value: string }[]
    return Object.fromEntries(rows.map((r) => [r.key.slice('tool_override.'.length), r.value]).filter(([tool]) => (TOOL_NAMES as string[]).includes(tool!)))
  }

  /** Sets the path to use for a tool, or with null goes back to finding it. */
  setToolOverride(tool: ToolName, path: string | null): void {
    if (path === null) this.db.prepare('DELETE FROM app_setting WHERE key = ?').run(`tool_override.${tool}`)
    else this.db.prepare('INSERT INTO app_setting (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(`tool_override.${tool}`, path)
  }

  /** Whether every merge in the project waits for the user's review. */
  projectReview(project: string): boolean {
    const row = this.db.prepare('SELECT review_required FROM project WHERE path = ?').get(project) as { review_required: number } | undefined
    return row?.review_required === 1
  }

  setProjectReview(project: string, on: boolean): void {
    this.db.prepare('UPDATE project SET review_required = ? WHERE path = ?').run(on ? 1 : 0, project)
  }

  /** Whether merges of this agent, and of the agents under it, wait for the user's review. */
  setReview(agent: string, on: boolean): void {
    this.db.prepare('UPDATE agent SET review_required = ? WHERE id = ?').run(on ? 1 : 0, agent)
  }

  /** The tools you allowed for the agent's whole session: their permission requests don't ask you. */
  allowedTools(agent: string): string[] {
    const row = this.db.prepare('SELECT allowed_tools_json FROM session WHERE id = (SELECT session_id FROM agent WHERE id = ?)').get(agent) as { allowed_tools_json: string } | undefined
    return row ? (JSON.parse(row.allowed_tools_json) as string[]) : []
  }

  setAllowedTools(agent: string, tools: string[]): void {
    this.db.prepare('UPDATE session SET allowed_tools_json = ? WHERE id = (SELECT session_id FROM agent WHERE id = ?)').run(JSON.stringify(tools), agent)
  }

  setUnread(agent: string, unread: [string, string][]): void {
    this.db.prepare('UPDATE agent SET unread_json = ? WHERE id = ?').run(unread.length ? JSON.stringify(unread) : null, agent)
  }

  /** Appends one entry to the agent's conversation and keeps its requests' state in step. */
  append(agent: string, entry: Entry): void {
    this.transaction(() => this.record(agent, this.conversation(agent), entry, Date.now()))
  }

  private record(agent: string, conversation: string, entry: Entry, now: number): void {
    const { event, status, at = now, ...content } = entry
    const author = event.type !== 'userMessage' ? 'agent' : event.message.author === 'user' ? 'me' : event.message.author
    this.db
      .prepare(
        `INSERT INTO message (conversation_id, seq, author, content_json, status, created_at)
         VALUES (?, (SELECT coalesce(max(seq), 0) + 1 FROM message WHERE conversation_id = ?), ?, ?, ?, ?)`,
      )
      .run(conversation, conversation, author, JSON.stringify({ event, ...content }), status, at)
    if (event.type === 'request') {
      this.db
        .prepare("INSERT INTO request (agent_id, id, kind, payload_json, status, created_at) VALUES (?, ?, ?, ?, 'open', ?)")
        .run(agent, event.request.id, event.request.kind.type, JSON.stringify(event.request.kind), now)
    } else if (event.type === 'requestResolved') {
      this.db
        .prepare("UPDATE request SET status = ?, answer_json = ?, answered_at = ? WHERE agent_id = ? AND id = ? AND status = 'open'")
        .run(entry.answer ? 'answered' : 'closed', entry.answer ? JSON.stringify(entry.answer) : null, now, agent, event.id)
    }
  }

  /** Every agent, oldest first (parents before their sub-agents): what agentd loads at start. */
  agents(): StoredAgent[] {
    const rows = this.db
      .prepare(
        `SELECT agent.id, kind, agent.name, status, parent_id, writes, working_directory, branch, agent.worktree_path, tmux_window, cli_session_ref, token_hash, unread_json, agent.review_required, session.allowed_tools_json, agent.model, agent.effort,
                project.path, CASE WHEN session.main_agent_id = agent.id THEN session.session_branch END AS session_branch, base_branch,
                session.worktree_path AS session_worktree,
                (SELECT original.agent_id FROM conversation fork JOIN conversation original ON original.id = fork.forked_from_conversation_id
                 WHERE fork.agent_id = agent.id) AS forked_from
         FROM agent JOIN session ON session.id = agent.session_id JOIN project ON project.id = session.project_id
         ORDER BY agent.rowid`,
      )
      .all() as Record<string, string | number | null>[]
    return rows.map((row) => ({
      id: String(row.id),
      kind: row.kind as AgentKind,
      name: String(row.name),
      status: row.status as AgentStatus,
      parentID: row.parent_id === null ? undefined : String(row.parent_id),
      workingDirectory: String(row.working_directory ?? row.path), // agents from before T23 ran in the project folder
      project: String(row.path),
      sessionBranch: row.session_branch === null ? undefined : { base: String(row.base_branch), branch: String(row.session_branch), worktree: String(row.session_worktree) },
      worktree: row.branch === null ? undefined : { branch: String(row.branch), path: String(row.worktree_path) },
      readOnly: row.writes === 0,
      ...(row.model === null ? {} : { model: String(row.model) }),
      ...(row.effort === null ? {} : { effort: String(row.effort) }),
      tmuxWindow: row.tmux_window === null ? undefined : String(row.tmux_window),
      sessionRef: JSON.parse(String(row.cli_session_ref)) as SessionRef,
      tokenHash: String(row.token_hash),
      unread: row.unread_json === null ? [] : (JSON.parse(String(row.unread_json)) as [string, string][]),
      review: row.review_required === 1,
      allowed: JSON.parse(String(row.allowed_tools_json)) as string[],
      ...(row.forked_from === null ? {} : { forkedFrom: String(row.forked_from) }),
    }))
  }

  addReport(agent: string, { goal, approach, assumptions }: { goal: string; approach: string; assumptions: string[] }): Report {
    const report: Report = { id: randomUUID(), goal, approach, assumptions: assumptions.map((text) => ({ text })), submittedAt: Date.now() }
    this.db
      .prepare('INSERT INTO report (id, agent_id, goal, approach, assumptions_json, submitted_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(report.id, agent, goal, approach, JSON.stringify(report.assumptions), report.submittedAt)
    return report
  }

  /** The agent's latest report: a later one replaces it. */
  report(agent: string): Report | undefined {
    return this.reportWhere('agent_id = ? ORDER BY rowid DESC LIMIT 1', agent)
  }

  reportByID(id: string): Report | undefined {
    return this.reportWhere('id = ?', id)
  }

  private reportWhere(where: string, value: string): Report | undefined {
    const row = this.db.prepare(`SELECT id, goal, approach, assumptions_json, submitted_at FROM report WHERE ${where}`).get(value) as
      | { id: string; goal: string; approach: string; assumptions_json: string; submitted_at: number }
      | undefined
    return row && { id: row.id, goal: row.goal, approach: row.approach, assumptions: JSON.parse(row.assumptions_json) as Report['assumptions'], submittedAt: row.submitted_at }
  }

  /** The user's verdict on each of the report's assumptions, in order. */
  setVerdicts(report: string, verdicts: ('accepted' | 'rejected')[]): void {
    const found = this.reportByID(report)
    if (!found) return
    const assumptions = found.assumptions.map((a, i) => ({ text: a.text, verdict: verdicts[i] ?? 'accepted' }))
    this.db.prepare('UPDATE report SET assumptions_json = ? WHERE id = ?').run(JSON.stringify(assumptions), report)
  }

  /** Serialize claims with dependency checks, including across SQLite connections. */
  ownership(actor: string, id: string, operation: 'claim_task' | 'release_task' | 'transfer_task', target?: string): Task {
    let result: Task | undefined
    this.transaction(() => {
      const tasks = this.tasks(actor)
      const task = tasks.find(t => t.id === id)
      if (!task) throw new Error('No such task in this session')
      if (operation === 'claim_task') {
        if (task.assignee || task.status !== 'todo') throw new Error('Task already assigned or not pending')
      } else if (task.assignee !== actor || task.status !== 'inProgress') throw new Error('Only the active owner can release or transfer this task')
      if (operation === 'transfer_task' && (!target || target === actor || !this.db.prepare('SELECT 1 FROM agent WHERE id=? AND session_id=(SELECT session_id FROM agent WHERE id=?)').get(target, actor)))
        throw new Error('Invalid target agent')
      if (operation !== 'release_task' && task.blockedBy.some(dep => !tasks.some(t => t.id === dep && t.status === 'done'))) throw new Error('Task is blocked')
      result = this.updateTask(actor, id, operation === 'release_task' ? { status: 'todo', assignee: undefined } :
        { status: 'inProgress', assignee: operation === 'claim_task' ? actor : target })
    })
    return result!
  }

  automaticTransfers(task: string) {
    return this.db.prepare("SELECT count(*) AS count, coalesce(max(at), 0) AS last FROM handoff WHERE task=? AND trigger!='manual'").get(task) as { count: number; last: number }
  }

  checkpoint(agent: string, task: string) {
    return this.db.prepare('SELECT summary, boundary FROM task_checkpoint WHERE agent=? AND task=?').get(agent, task) as
      { summary: string; boundary: number } | undefined
  }

  saveProgress(agent: string, task: string, summary: string, changes: Partial<Omit<Task, 'id'>>) {
    let updated: Task | undefined
    this.transaction(() => {
      const current = this.tasks(agent).find(t => t.id === task)
      if (current?.assignee !== agent || current.status !== 'inProgress') throw new Error('Only the active owner can checkpoint')
      updated = this.updateTask(agent, task, changes)
      // Do not acknowledge steering messages that arrived during the current turn.
      const entries = this.entries(agent)
      const start = entries.findLastIndex(e => e.event.type === 'turnStarted')
      const boundary = start >= 0 && !entries.slice(start).some(e => e.event.type === 'turnFinished' || e.event.type === 'ended')
        ? start : entries.length
      this.db.prepare('INSERT OR REPLACE INTO task_checkpoint(task,agent,summary,boundary) VALUES(?,?,?,?)')
        .run(task, agent, summary, boundary)
    })
    return updated!
  }

  lastHandoff(agent: string) {
    return this.db.prepare('SELECT task, previous, current, trigger, at, boundary, strategy, estimate, checkpoint_boundary AS checkpointBoundary FROM handoff WHERE agent=? ORDER BY id DESC LIMIT 1').get(agent) as
      { task: string | null; previous: AgentKind; current: AgentKind; trigger: string; at: number; boundary: number; strategy: "D" | "I2" | null; estimate: number | null; checkpointBoundary: number } | undefined
  }

  /** The CLI session that holds the entry before `length`, when a handoff has replaced it since. */
  sessionBefore(agent: string, length: number): { kind: AgentKind; ref: SessionRef; model?: string; effort?: string } | undefined {
    const row = this.db.prepare('SELECT previous, previous_session, previous_model, previous_effort FROM handoff WHERE agent = ? AND boundary >= ? ORDER BY id LIMIT 1').get(agent, length) as
      { previous: AgentKind; previous_session: string; previous_model: string | null; previous_effort: string | null } | undefined
    return row && { kind: row.previous, ref: JSON.parse(row.previous_session) as SessionRef, model: row.previous_model ?? undefined, effort: row.previous_effort ?? undefined }
  }

  /** `task` is undefined for a chat you switched to another CLI's model. */
  replaceSession(agent: string, task: string | undefined, previous: AgentKind, current: AgentKind, trigger: string, session: Parameters<Store['resumed']>[1] & { model?: string; effort?: string }, context: { strategy: 'D' | 'I2'; estimate: number }): void {
    this.transaction(() => {
      if (task !== undefined && !this.tasks(agent).some(t => t.id === task && t.assignee === agent && t.status === 'inProgress')) throw new Error('Task ownership changed')
      this.db.prepare(`INSERT INTO handoff(agent,task,previous,current,trigger,at,boundary,strategy,estimate,checkpoint_boundary,previous_session,previous_model,previous_effort)
        SELECT ?,?,?,?,?,?,?,?,?,?,cli_session_ref,model,effort FROM agent WHERE id=?`)
        .run(agent, task ?? null, previous, current, trigger, Date.now(), this.entries(agent).length, context.strategy, context.estimate, (task !== undefined && this.checkpoint(agent, task)?.boundary) || 0, agent)
      this.db.prepare('UPDATE agent SET kind=?, model=?, effort=? WHERE id=?').run(current, session.model ?? null, session.effort ?? null, agent)
      this.resumed(agent, session)
    })
  }

  /** Adds a task to the list of `agent`'s session. */
  addTask(agent: string, { title, notes, assignee, blockedBy = [], size }: Pick<Task, 'title'> & Partial<Pick<Task, 'notes' | 'assignee' | 'blockedBy' | 'size'>>): Task {
    const id = randomUUID()
    const now = Date.now()
    this.db
      .prepare(
        "INSERT INTO task (id, session_id, title, notes, assignee_agent_id, status, blocked_by_json, created_at, updated_at, size) SELECT ?, session_id, ?, ?, ?, 'todo', ?, ?, ?, ? FROM agent WHERE id = ?",
      )
      .run(id, title, notes ?? null, assignee ?? null, JSON.stringify(blockedBy), now, now, size ?? null, agent)
    return this.tasks(agent).find((t) => t.id === id)!
  }

  /** Changes a task in `agent`'s session; undefined if there's no such task there. */
  updateTask(agent: string, id: string, changes: Partial<Omit<Task, 'id'>>): Task | undefined {
    const task = this.tasks(agent).find((t) => t.id === id)
    if (!task) return undefined
    const now = Date.now()
    const ended = changes.status === 'done' || changes.status === 'failed'
    const next: Task = { ...task, ...changes }
    if (next.assignee !== task.assignee || next.status !== 'inProgress') this.db.prepare('DELETE FROM task_checkpoint WHERE task=?').run(id)
    if (changes.status === 'inProgress' && next.startedAt === undefined) next.startedAt = now
    if (changes.status && ended !== (task.finishedAt !== undefined)) {
      if (ended) next.finishedAt = now
      else delete next.finishedAt
    }
    this.db
      .prepare('UPDATE task SET title = ?, notes = ?, assignee_agent_id = ?, status = ?, blocked_by_json = ?, updated_at = ?, started_at = ?, finished_at = ?, size = ?, reason = ? WHERE id = ?')
      .run(next.title, next.notes ?? null, next.assignee ?? null, next.status, JSON.stringify(next.blockedBy), now, next.startedAt ?? null, next.finishedAt ?? null, next.size ?? null, next.reason ?? null, id)
    return next
  }

  addSnapshot(agent: string, message: string, { head, files }: Snapshot): void {
    this.db.prepare('INSERT OR REPLACE INTO snapshot (agent_id, message_id, head, files) VALUES (?, ?, ?, ?)').run(agent, message, head, files)
  }

  snapshot(agent: string, message: string): Snapshot | undefined {
    return this.db.prepare('SELECT head, files FROM snapshot WHERE agent_id = ? AND message_id = ?').get(agent, message) as Snapshot | undefined
  }

  /** The task list of `agent`'s session, oldest first. */
  tasks(agent: string): Task[] {
    const rows = this.db
      .prepare('SELECT id, title, notes, assignee_agent_id, status, blocked_by_json, started_at, finished_at, size, reason FROM task WHERE session_id = (SELECT session_id FROM agent WHERE id = ?) ORDER BY rowid')
      .all(agent) as { id: string; title: string; notes: string | null; assignee_agent_id: string | null; status: TaskStatus; blocked_by_json: string; started_at: number | null; finished_at: number | null; size: TaskSize | null; reason: SpawnReason | null }[]
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      ...(r.notes === null ? {} : { notes: r.notes }),
      ...(r.assignee_agent_id === null ? {} : { assignee: r.assignee_agent_id }),
      status: r.status,
      blockedBy: JSON.parse(r.blocked_by_json) as string[],
      ...(r.started_at === null ? {} : { startedAt: r.started_at }),
      ...(r.finished_at === null ? {} : { finishedAt: r.finished_at }),
      ...(r.size === null ? {} : { size: r.size }),
      ...(r.reason === null ? {} : { reason: r.reason }),
    }))
  }

  /** Records a merge attempt; one waiting for review names the agent that asked and the report it was asked with. Returns its id. */
  addMerge(child: string, { targetBranch, status, commit, by, report }: { targetBranch: string; status: MergeStatus; commit?: string; by?: string; report?: string }): string {
    const id = randomUUID()
    this.db
      .prepare('INSERT INTO merge (id, child_agent_id, target_branch, status, reviewer, commit_sha, by_agent_id, report_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, child, targetBranch, status, status === 'pendingReview' ? 'me' : 'parent', commit ?? null, by ?? null, report ?? null, Date.now())
    return id
  }

  /** How a reviewed merge ended: merged or conflicting once approved, or rejected with the user's feedback. */
  /** A merge waiting for review takes the sub-agent's new report. */
  setMergeReport(id: string, report: string): void {
    this.db.prepare("UPDATE merge SET report_id = ? WHERE id = ? AND status = 'pendingReview'").run(report, id)
  }

  setMerge(id: string, { status, commit, feedback }: { status: MergeStatus; commit?: string; feedback?: string }): void {
    this.db.prepare('UPDATE merge SET status = ?, commit_sha = ?, feedback = ? WHERE id = ?').run(status, commit ?? null, feedback ?? null, id)
  }

  /** Merges waiting for the user's review, oldest first. */
  pendingMerges(): PendingMerge[] {
    const rows = this.db
      .prepare("SELECT id, child_agent_id, target_branch, by_agent_id, report_id FROM merge WHERE status = 'pendingReview' ORDER BY rowid")
      .all() as Record<string, string>[]
    return rows.map((row) => ({ id: row.id!, child: row.child_agent_id!, targetBranch: row.target_branch!, by: row.by_agent_id!, report: row.report_id! }))
  }

  /** Every merge attempt of the agent's branch, oldest first. */
  merges(child: string): Merge[] {
    const rows = this.db.prepare('SELECT target_branch, status, commit_sha FROM merge WHERE child_agent_id = ? ORDER BY rowid').all(child) as {
      target_branch: string
      status: MergeStatus
      commit_sha: string | null
    }[]
    return rows.map((row) => ({ targetBranch: row.target_branch, status: row.status, ...(row.commit_sha ? { commit: row.commit_sha } : {}) }))
  }

  /** The agent's conversation, in order, as UI protocol entries. */
  /** The text of your first message in the agent's chat, if you've sent one. */
  firstMessage(agent: string): string | undefined {
    const row = this.db
      .prepare(
        `SELECT json_extract(content_json, '$.event.message.text') AS text FROM message
         WHERE conversation_id = (SELECT id FROM conversation WHERE agent_id = ? ORDER BY rowid DESC LIMIT 1) AND author = 'me'
         ORDER BY seq LIMIT 1`,
      )
      .get(agent) as { text: string } | undefined
    return row?.text
  }

  /** The events of `agents`' latest conversations that make up their team's messages (T58), oldest first. */
  teamEvents(agents: string[]): { agent: string; at: number; entry: Omit<Entry, 'status'> }[] {
    if (agents.length === 0) return []
    const rows = this.db
      .prepare(
        `SELECT c.agent_id AS agent, m.created_at AS at, m.content_json FROM message m JOIN conversation c ON c.id = m.conversation_id
         WHERE c.rowid IN (SELECT max(rowid) FROM conversation WHERE agent_id IN (${agents.map(() => '?').join(',')}) GROUP BY agent_id)
           AND json_extract(m.content_json, '$.event.type') IN ('userMessage', 'toolCallStarted', 'toolCallFinished', 'request', 'requestResolved', 'usage')
         ORDER BY m.created_at, m.seq`,
      )
      .all(...agents) as { agent: string; at: number; content_json: string }[]
    return rows.map((row) => ({ agent: row.agent, at: row.at, entry: JSON.parse(row.content_json) as Omit<Entry, 'status'> }))
  }

  entries(agent: string): Entry[] {
    const rows = this.db
      .prepare(
        `SELECT content_json, status, created_at FROM message
         WHERE conversation_id = (SELECT id FROM conversation WHERE agent_id = ? ORDER BY rowid DESC LIMIT 1)
         ORDER BY seq`,
      )
      .all(agent) as { content_json: string; status: AgentStatus; created_at: number }[]
    return rows.map((row) => ({ ...(JSON.parse(row.content_json) as Omit<Entry, 'status'>), status: row.status, at: row.created_at }))
  }

  /**
   * The messages of every chat whose text contains `query`, ignoring case, newest first (T40). `index` counts the chat's
   * messages, yours and the agent's, from 0, so the app can scroll to the hit.
   * shortcut: scans every stored message's JSON on each search; T49 folds the deltas and T50 measures, then add an index if slow.
   */
  search(query: string, limit = 50): SearchHit[] {
    const like = `%${query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`
    const rows = this.db
      .prepare(
        `WITH latest AS (SELECT agent_id, max(rowid) AS conversation FROM conversation GROUP BY agent_id),
         events AS (
           SELECT latest.agent_id AS agent, m.conversation_id AS cid, m.rowid AS rid, m.seq, m.author, m.created_at AS at,
                  json_extract(m.content_json, '$.event.type') AS type, m.content_json
           FROM message m JOIN conversation c ON c.id = m.conversation_id JOIN latest ON latest.conversation = c.rowid
         ),
         messages AS (
           SELECT agent, cid, rid, seq, author, at, type, row_number() OVER (PARTITION BY cid ORDER BY seq) - 1 AS idx,
                  CASE type WHEN 'userMessage' THEN json_extract(content_json, '$.event.message.text') ELSE json_extract(content_json, '$.event.id') END AS body
           FROM events WHERE type IN ('userMessage', 'messageStarted')
         ),
         deltas AS (
           SELECT cid, json_extract(content_json, '$.event.id') AS id, group_concat(json_extract(content_json, '$.event.text'), '' ORDER BY seq) AS text
           FROM events WHERE type = 'textDelta' GROUP BY cid, id
         )
         SELECT messages.agent, messages.author, messages.at, messages.idx AS "index",
                CASE messages.type WHEN 'userMessage' THEN messages.body ELSE deltas.text END AS content
         FROM messages LEFT JOIN deltas ON messages.type = 'messageStarted' AND deltas.cid = messages.cid AND deltas.id = messages.body
         WHERE content LIKE ? ESCAPE '\\'
         ORDER BY messages.rid DESC LIMIT ?`,
      )
      .all(like, limit) as { agent: string; author: string; at: number; index: number; content: string }[]
    return rows.map(({ content, ...hit }) => ({ ...hit, author: hit.author as SearchHit['author'], snippet: snippet(content, query) }))
  }

  private transaction(work: () => void): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      work()
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
}
