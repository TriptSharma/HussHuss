# T63: any agent can start a sub-agent on any CLI and model

You asked that every agent can launch Claude Code, Codex, or any model added later. spawn_agent now offers every installed CLI and its models, and each agent keeps the model it was started on.

## Done

- **A tool list built at run time.** The MCP shim asks agentd for its tools when a CLI starts. spawn_agent's `agent_type` then lists only the CLIs installed, so a CLI that isn't installed isn't offered and a new one shows up by itself. An agentd from before this change gives the built-in list.
- **A `model` on spawn_agent.** The tool description lists each CLI's models, with a note on when each fits:
  - **Claude Code:**
    - `opus`: hard design, tricky bugs, careful review;
    - `sonnet`: most coding;
    - `haiku`: S tasks, searches, summaries.

    These are the aliases `claude --model` takes, so they follow each family's latest model.
  - **Codex:** any model name, passed to Codex as given. It can't list its models until it's signed in (T46).
  - Leaving `model` out keeps the CLI's default. A model the CLI doesn't list is refused with the valid ones: "model for Claude Code must be one of: opus, sonnet, haiku".
- **Each agent keeps its model** through app restarts, resuming and forking. It's a new column in the store.
- **The app shows it:**
  - under the chat title, for example "in ‹its session› · Claude Code · haiku";
  - next to the agent in the session panel, for example "reader · haiku".
- **CLI names come from the adapters** ("Claude Code", "Codex"). A built-in name is kept only for old chats whose CLI isn't installed anymore.
- **Adding a CLI** now takes:
  - its adapter and protocol;
  - a line each in agentd's and the runner's startup;
  - its name in the `AgentKind` list.

  Its name and models then reach spawn_agent and the app by themselves.

![A lead and its haiku reader](img/t63-model.png)

## Evidence

- `npm test`: 20 files, all passing, 5 skipped. Typecheck is clean.
- **Tests:**
  - the shim lists agentd's CLIs and models, and falls back to the built-in list;
  - agentd's `tools` call offers only installed CLIs;
  - a listed model reaches the CLI, and an unknown one is refused;
  - the model survives a stop and a resume;
  - `hello` carries each CLI's name.
- **Live, Claude Code:** asked "Start one reader sub-agent on the haiku model…", the lead called spawn_agent with `model: haiku`.
  - The reader's process ran `claude … --model haiku` (checked with `ps`).
  - The panel showed "reader · haiku" with its own numbers: 34.0k input tokens, 3 calls.

## Issues still open

- **Codex** sub-agents and Codex's model list are untested until HussHuss's Codex is signed in (T46). Until then Codex takes any model name and runs its default when none is given.
- **New chat** still picks only the CLI, not a model, as planned.
- **Deferred tools.** Claude Code loads the app's tools on demand, so a lead's first use of spawn_agent costs one extra model call (ToolSearch). That's Claude Code's behaviour; it showed in the run above.
