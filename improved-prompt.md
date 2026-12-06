# Build a native macOS app: a chat-style front end for CLI coding agents, running on tmux

## Goal
Build a macOS app that gives a better interface for running and coordinating AI coding agents. Support two CLI agents from v1: Claude Code and OpenAI's Codex CLI. Put each one behind a common agent adapter, so more agents can be added later without changing the UI. Every agent runs as a real process inside tmux. The app is the UI and control layer, and tmux keeps the processes alive. So agents keep running when the app is closed, and I can always `tmux attach` to any agent from a normal terminal.

What makes this better than using a terminal directly:
1. A chat interface like Claude or ChatGPT instead of raw terminal output.
2. A hierarchy of agents. I talk to one main agent that coordinates: it delegates work to sub-agents and keeps track of it, and sub-agents can start their own sub-agents. Every agent that changes code works in its own git worktree.
3. Forking. I can branch any conversation from any earlier message and take it in a new direction without losing the original.

## Core concepts
- **Project**: a local folder (usually a git repo) that agents work in.
- **Agent**: one CLI agent process in one tmux window. It has an id, a type (claude-code or codex), a parent agent (or none), a working folder (its own git worktree if it changes files), a status, and a conversation.
- **Agent adapter**: the code for one CLI that implements the common agent interface (see "Common agent interface"). The rest of the app only talks to that interface.
- **Main agent**: the coordinator at the root of a session. I talk to it by default. It delegates work and keeps track of it, but never edits files itself.
- **Sub-agent**: an agent started by another agent. Together they form a tree. Agent types can be mixed in one tree: a Claude Code main agent can start a Codex sub-agent, and the other way round.
- **Conversation**: the ordered messages of one agent. Conversations also form a tree through forks: each fork records the conversation and the message it branched from.
- **Session**: one main agent working on a project, with its own session branch (see Worktrees).
- **Task**: a piece of work the main agent delegates. It links to the agent doing it, that agent's branch, and a status.

Note: Claude Code has its own built-in subagents, which run inside one process. Those are not what this means. Our sub-agents are separate agent processes in their own tmux windows, so I can see each one and talk to it.

## tmux integration
- Use a dedicated tmux server socket (`tmux -L <app-name>`) with its own config file, so the app never touches my personal tmux sessions and my `~/.tmux.conf` doesn't affect it.
- Default mapping: one tmux session per project and one window per agent, named by agent id. If you choose a different mapping, explain why.
- Quitting the app does not kill agents. On launch, the app reconnects to the tmux server, finds the running agents and restores the UI.
- Every agent view has a "Copy attach command" action and a "Show terminal" toggle that shows the live tmux pane inside the app through an embedded terminal.
- Prefer event-driven output (tmux control mode, `tmux -C`) over polling `capture-pane` in a loop.
- On first run, detect a missing or too-old tmux and tell me how to install it with Homebrew.

## How the app talks to agents (decide this first, in the design doc)
Scraping the terminal UI is not acceptable as the source of truth for chat messages. Evaluate these two options and pick one:
- **A. Structured mode:** run the agent in its streaming JSON mode (for Claude Code: `-p --output-format stream-json --input-format stream-json`) inside the tmux window, and build the chat from those events.
- **B. Interactive mode:** run the agent's normal terminal UI in tmux, so attaching from a terminal is fully usable. Read structured messages from the agent's own session transcript files and hooks, and send input with tmux paste buffers using bracketed paste, so multi-line input works.

Make this decision for both Claude Code and Codex. For Codex, check its equivalents, such as its non-interactive JSON output and session resume. The choice can differ per agent, as long as both fit the same adapter interface.

Write down the trade-offs before building: message fidelity, how permission prompts reach the app, what attaching from a terminal feels like, and how each option supports forking. Check every CLI flag against the installed version instead of assuming it exists. If the CLI doesn't support something this spec needs, tell me rather than quietly working around it.

## Common agent interface
Every agent, whatever CLI it runs, is driven through one interface. The UI, the store and the coordination code only see this interface and its events. There is no `if agent type == ...` anywhere outside the adapters.

**Operations** each adapter implements:
- `launch(config)`: start the agent in a tmux window, with its working folder, read-only flag, the app's MCP tools and an optional first message.
- `send(message)`: send a message from me or from the parent agent.
- `respond(request_id, answer)`: answer a permission request, question or plan approval.
- `interrupt()`: stop the current turn, keeping the agent alive.
- `stop()`: end the agent process.
- `resume(session)`: start a new process from a stored session, e.g. after a reboot.
- `fork(session, at_message)`: create a new session cut at that message.
- `events()`: a stream of the events below.
- `capabilities`: what this CLI supports, such as forking from a specific message or plan approval. When a CLI can't do something, the UI disables that action and says why. It never branches on agent type.

**Events**, the same shape for every CLI:
- session started, with the CLI's session id
- assistant message: started, text streaming in, finished
- tool call: started and finished, with name, input and output, and a diff for file edits
- permission request, question or plan, each with an id that `respond` answers
- status changed: running, idle, waiting for input, waiting for permission, done, failed
- turn finished
- error

**Rules:**
- Every agent process runs in a tmux window, whatever the adapter uses inside it (stream JSON, `exec --json`, an app server). Don't use a CLI's own background-agent features, such as Claude Code's `--bg` and `agents`, because they run agents outside tmux and outside the app's agent tree.
- One shared contract test suite runs against every adapter. An adapter is done only when it passes the same tests.

**Adapter notes** (checked on Claude Code 2.1.331 and Codex 0.173.0; recheck against the installed versions):
- **Claude Code:** `-p` with `--output-format stream-json` and `--input-format stream-json`; `--resume`, `--fork-session` and `--session-id`; `--mcp-config`; `--permission-prompt-tool` for routing permission prompts to the app; `--permission-mode` and `--disallowedTools` for a read-only main agent.
- **Codex:** `exec --json`; `exec resume` and `exec fork`; `--sandbox read-only` for a read-only main agent; MCP servers through config overrides (`-c`). Also evaluate the experimental `app-server` command for structured two-way communication. `fork` takes a session id, so check whether it can fork from a specific message. How Codex permission requests reach the app is not confirmed yet.

## Agent hierarchy and routing
- The main agent is a coordinator, not a worker. It never edits files itself. It breaks my requests into tasks, hands each task to a sub-agent, tracks progress, reviews and merges results, and reports back to me. It can read the code and answer my questions directly.
- The app enforces this: the main agent runs in the CLI's read-only mode with file-editing tools turned off. Check how each CLI supports this.
- The main agent keeps a task list through app tools. Each task links to the agent doing it, that agent's branch, and a status: to do, in progress, in review, merged or failed. The list is saved in the app's store and shown in the UI.
- For each new request, the main agent decides whether to answer it, send it to an existing sub-agent, or start a new one.
- Any agent can start sub-agents, so the tree can be more than one level deep.
- Agents control the tree through tools the app provides. Run these as a local MCP server that the app adds to every agent it launches (through each CLI's own MCP configuration), connected to the app over a Unix domain socket. Minimum tools:
  - `spawn_agent(task, name?, agent_type?, writes?)` returns an agent id. See Worktrees for `writes`.
  - `send_to_agent(agent_id, message)`
  - `list_agents()` and `get_agent_status(agent_id)`
  - `wait_for_agent(agent_id, timeout)` returns the final result
  - `stop_agent(agent_id)`
  - `submit_work(goal, approach, assumptions, proof?)` is how a worker hands in its completion report (see Worktrees)
  - `merge_agent(agent_id)` merges a finished worker's branch into its parent's branch, or waits for my approval if review is on. It refuses if the worker hasn't submitted a report.
  - `create_task`, `update_task` and `list_tasks` for the main agent's task list
  - `ask_user(question, options?, multi_select?)` asks me a structured question (see "When an agent needs my response")
- An agent can only message or stop its own descendants. The main agent can reach any agent in its project.
- When a sub-agent finishes, the app delivers its final result to the parent as a message automatically.
- The app enforces limits itself (don't rely on prompting the agents): maximum depth (default 3), maximum concurrent agents (default 8), and stopping a parent stops all of its descendants.
- I can open any sub-agent and message it directly. When I do, the app tells the parent agent, so the parent knows what changed.

## Worktrees for agents that change files
- Every agent that changes files works in its own git worktree on its own branch. Two agents never write in the same folder. This applies to sub-agents at every level and to forks.
- Agents that only read, such as the main agent and research or review agents, don't get a worktree. They run in read-only mode so they can't change files by accident.
- `spawn_agent` takes `writes` (default true). When it's true, the app creates the worktree and branch before starting the agent.
- **Session branch:** when I start a session, the app creates a session branch from my current branch, in its own worktree. The main agent reads from it, and its direct sub-agents merge into it. My own checkout doesn't change until I merge the session branch, which the app offers as a button.
- **Where branches start:** a worker's branch starts from the last commit on its parent's branch (the session branch, for the main agent's sub-agents). The app commits nothing for it. A new worktree doesn't include uncommitted changes, so a parent commits what the worker needs before starting it. If the parent had uncommitted changes, the spawn result says they were left out.
- **Naming and location:** branches are named like `<app-name>/<agent-name>-<short-id>`. Worktrees live outside the repo, for example in the app's Application Support folder, so they don't clutter the project.
- **Setup script:** each project can have a setup script that runs in every new worktree before the agent starts (install dependencies, copy `.env` files), since a new worktree has no untracked files.
- **Completion report:** when a worker finishes, it commits its work and submits a report with `submit_work`. Its branch can't be merged without one. The report has:
  - **Goal:** the task it was given, in its own words.
  - **How:** its approach and the main changes, with the files it touched.
  - **Assumptions:** each decision it made without being told, listed separately so the reviewer can accept or reject each one. "None" is a valid answer.
  - **Proof of completion (experimental, off by default):** evidence that the work meets the goal, such as tests run and their results, commands and their output, or screenshots. Turned on per project. When it's on, a missing or failing proof blocks the merge.
- **Merging:** by default the parent reads the report, checks the diff and merges with `merge_agent`. The app runs the git merge and puts the report in the merge commit message. If the parent rejects an assumption, it sends the worker back with a correction instead of merging. If there's a conflict, a parent that is a worker fixes it, and the main agent hands it to a worker. Either can ask me instead.
- **My review:** a project setting, which I can also turn on for a single agent, makes merges wait for me. The app shows the completion report and the diff side by side, and I approve, reject single assumptions, or send change requests back to the worker. Whatever the setting, I can open any agent's diff at any time.
- **Cleanup:** after a branch is merged or I discard it, the app removes the worktree and branch. It never deletes a worktree with uncommitted or unmerged work without asking me.
- **Not a git repo:** the app offers to run `git init`. If I decline, only one writing agent can run at a time in that project, and the app warns me.

## Chat interface
Modeled on the Claude and ChatGPT desktop apps. Keep the design minimalist and uncluttered: the chat is the focus, and everything else stays out of the way until I need it.
- **Default window:** the sidebar, the chat and a thin status bar. Nothing else is open.
- **Left sidebar:** projects, then conversations, with forks nested under the conversation they came from. Search across all conversations.
- **Main pane:** streaming message list with markdown, syntax-highlighted code blocks with a copy button, and collapsible tool calls. File edits show as diffs.
- **Composer:** multi-line input. Enter sends and Shift+Enter adds a new line. A stop button while the agent is running, and drag-and-drop to attach files.
- **Task list above the composer:** like Claude, the agent's task list sits just above the text box in that agent's chat. Each task shows a status icon, its agent and its branch. It collapses to one line ("3 of 5 done"), and clicking a task opens its agent's chat or its completion report. It's hidden when there are no tasks. When a question card is open, the card sits closest to the text box and the task list collapses to one line above it.
- **Top pane (collapsible):** the agent tree, across the top of the window above the chat. It shows the main agent and all sub-agents, each with a small status dot: running, waiting for my input, waiting for permission, idle, done or failed. Clicking an agent opens its conversation, branch and diff. Collapsed by default, opened with a toolbar button or a shortcut, and it remembers whether it was open.
- **Status bar (bottom of the window):** three compact items, each hidden when there's nothing to show:
  - **Agent statuses**, e.g. "3 running · 1 waiting". Clicking it opens the top pane.
  - **Needs you count.** Clicking it opens the Needs you inbox: every open question and permission request from every agent, answered in place (see "When an agent needs my response").
  - **Review count.** Clicking it opens the review queue: merges waiting for my approval, each with its completion report and diff.
  - The inbox and review queue open from the status bar and close when I'm done. They are not permanent panels.
- **Keyboard-first:** shortcuts for new chat, quick switcher, fork, stop, toggling the top pane and toggling the terminal.
- **Visual style:** native macOS controls and system fonts, generous whitespace, and color used only for status. No dashboards and no permanent side panels.

## When an agent needs my response
Agents often stop and wait for me. These requests show up as interactive cards in the chat, the way they do in the Claude and ChatGPT apps, never as raw terminal text.
- **Kinds of request**, each with its own card:
  - **Permission:** the agent wants to run a command, edit a file or use a tool. The card shows the exact command or a diff, with Allow once, Always allow (for this agent or this project), and Deny with an optional reason.
  - **Multiple choice:** a question with option buttons, single- or multi-select, plus an "Other" field for my own answer.
  - **Free text:** a question with a reply box.
  - **Plan approval:** the agent shows a plan and waits for Approve, or Request changes with my comments.
- **Where they show up:** inline in that agent's chat, pinned above the composer until answered; in the "Needs you" inbox, which collects open requests from every agent, oldest first; in the Needs you count in the status bar; as a status dot on the agent in the agent tree; and as a macOS notification. Simple ones (allow or deny, short multiple choice) can be answered from the notification itself.
- **Capturing them:** turn each CLI's own permission prompts and questions into these cards. For Claude Code, look at its permission prompt tool and hooks; for Codex, its approval requests. Also add an `ask_user` tool to the app's MCP server so any agent can ask a structured question the same way.
- **Sub-agents:** a sub-agent's request comes straight to me, not through the main agent. The main agent can see that the sub-agent is waiting on me.
- **Waiting:** an agent with an open request shows "waiting for my input" or "waiting for permission". Requests never time out and are never answered automatically.
- **History:** after I answer, the card stays in the chat in its answered state, so it survives restarts and shows up in forks.
- If I type a normal message while a question is open, it is sent as the answer to that question.

## Forking a conversation
- Every message, mine or the agent's, has a "Fork from here" action.
- A fork creates a new conversation with every message up to and including that one. The original is not changed.
- When I fork from one of my own messages, I can edit it before it is sent, like editing a message in ChatGPT.
- The fork runs as a new agent process in its own tmux window, with the agent's context restored to the fork point. Work out how to do this with the CLI. For Claude Code, look into building a truncated copy of the session transcript and resuming it, and check `--resume` and `--fork-session`. For Codex, find the equivalent way to resume a session from a cut-down history. If either CLI can't fork from the middle of a conversation, tell me what is possible instead. Document the approach in the design doc.
- Forking a conversation does not rewind files on disk, so forks follow the worktree rules: a forked worker gets its own new worktree, and a forked main agent gets its own session branch. Work from two forks never mixes.
- A fork does not copy running sub-agents. Their earlier results stay in the history as messages.
- Show where a fork came from in the sidebar nesting, and with a "Forked from <conversation> at <message>" link at the top of the forked chat.
- Stretch goal: record a git checkpoint at each agent turn, so a fork can also restore files to their state at the fork point.

## Persistence
- The app keeps its own SQLite store of projects, agents, conversations, messages and fork lineage. History survives tmux server restarts and reboots.
- After a reboot, when the tmux processes are gone, conversations can still be read and can be resumed by starting a new agent process from the stored session.

## Tech stack
- Electron with React and TypeScript, macOS only. This is decided (switched from Swift on 2026-12-03; see DESIGN.md §2.1).
- Suggested libraries: xterm.js for the embedded terminal, SQLite for storage. Swap these only for a strong reason, and explain why.
- The packaged app must run without development tools: no Node install, no `node_modules` in the bundle.

## Out of scope for v1
Agents other than Claude Code and Codex, remote machines and SSH, cloud sync, multiple users, Windows and Linux, and an in-app code editor.

## How to work
Track progress in `TASKS.md`. It breaks the steps below into small, ordered tasks with dependencies. Tick each task off as you finish it.

1. **Set up the environment first, before anything else.** Write a setup script (e.g. `scripts/setup.sh`) that is safe to run more than once, and run it. Ask me before installing anything.
   - Install tmux with Homebrew if it's missing or too old, and print its version.
   - Create the app's dedicated tmux server (`tmux -L <app-name>`) with its own config file passed with `-f`, so my `~/.tmux.conf` never changes its behavior. Check that a session can be started, sent input, read from and killed.
   - Check that the Claude Code and Codex CLIs are installed and logged in, and that git, Node and npm are present.
   - Print a short pass/fail report. If anything fails, stop and tell me instead of working around it.
2. Before writing any app code, finish the design doc. `DESIGN.md` is a first draft written before the CLIs were tested. Settle its open questions with the spikes in `TASKS.md`. It should cover the architecture, the data model, the agent adapter interface, the integration choice (A or B) for each CLI, how forking restores context for each CLI, the worktree and merge lifecycle, how the main agent is kept read-only, how each CLI's questions and permission prompts are captured, and how the control socket and MCP server work. Stop and show it to me.
3. Then build in milestones. Each one must run and be demoable:
   - **M1:** Launch one Claude Code agent in tmux from the app, chat with it in the chat UI, answer its questions and permission prompts as cards in the chat, and toggle to the raw terminal.
   - **M2:** Spawn test, to prove the core idea early. Give the main agent a minimal `spawn_agent` tool and result delivery, with no worktrees or panels yet. Ask it to split a small job into three parts. It must start three sub-agents, each in its own tmux window and running at the same time, and all three results must come back to it.
   - **M3:** Add the Codex adapter. Start a Codex agent from the same UI with no Codex-specific code outside its adapter. It passes the same contract tests as the Claude Code adapter.
   - **M4:** Persistence and reattach. Quit and relaunch the app and the agents are still there. After a reboot the history is still there.
   - **M5:** Worktrees: the session branch, a worktree per writing agent, the setup script, completion reports, merging with the review option, and cleanup.
   - **M6:** Fork from any message for both agent types, including editing before forking.
   - **M7:** Sub-agents and coordination: the MCP control tools, the main agent as a read-only coordinator with its task list, mixed Claude Code and Codex trees, the agent tree in the top pane, the task list above the composer, the status bar with the Needs you inbox and review queue, and the limits.
   - **M8:** macOS notifications for questions, permission prompts and merges waiting for review (with answer buttons), search, keyboard shortcuts and polish.
   - **Experimental:** proof of completion in reports, behind its per-project setting.
4. Write tests for the tmux layer, the adapter contract (run against both CLIs), the store, the worktree and merge logic, and the fork truncation logic. For each milestone, tell me how to check it by hand.

## Acceptance checks
- I ask the main agent for a change that splits into three tasks. It creates three tasks and starts three sub-agents that run at the same time, each in its own worktree and tmux window. The main agent edits no files itself, and both results are merged into the session branch without me copying anything.
- Two workers edit the same file at the same time without overwriting each other. A conflict at merge time goes to a worker to fix, or to me.
- A worker that hasn't submitted a completion report can't be merged. Once it has, the goal, approach and assumptions show from the task list, the review queue and the merge commit message.
- With review turned on, nothing merges until I approve the report and diff in the app.
- My project folder's checkout doesn't change until I merge the session branch.
- A Claude Code main agent starts a Codex sub-agent. The Codex agent's chat renders as well as Claude Code's, and its result reaches the main agent.
- A new window shows only the sidebar, the chat and the status bar. With nothing running or waiting, the status bar is empty.
- `tmux -L <app-name> ls` lists the agents, and attaching to one from Terminal.app shows that live agent.
- I quit the app in the middle of a task. The agents keep working, and when I relaunch, the UI catches up.
- I fork from the 3rd message of a 10-message chat. The fork shows messages 1 to 3, the forked agent remembers only those, and the original chat is unchanged.
- A sub-agent two levels down asks me a multiple-choice question, then asks permission to run a command. Both show up as cards in its chat and in the Needs you inbox. I can answer from the app or from the notification, and the answered cards stay in the chat history.
