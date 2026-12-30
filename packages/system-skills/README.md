# @clowdy/system-skills

The skills that ship with Clowdy and make it work. They are the manual an agent follows inside the app: how to take a request from a user, split it into tasks, do the work, check the result with commands the agent ran and report in plain words. They are text, not code: no enforcement, so every rule must be something a model can follow with the engine's own tools (Read, Edit, Bash, Grep), the few Clowdy tools below and the `clowdy thread` shell command.

## What it is

One Claude-format plugin named `clowdy` (`.claude-plugin/plugin.json`) with one folder per skill in `skills/`. Skills appear as `clowdy:<folder>`. The folder names carry no `clowdy-` prefix, because the plugin name is the namespace.

## How engines load it

Design settled in `.briefback/mvp/research/skills-in-engines.md` and built in Stage 8 of the MVP plan:

- The daemon copies the package to `<dataDir>/system-skills/<contentHash>/` (read-only, outside the app bundle) and points every engine at that copy.
- **Every agent** runs over ACP (Claude Code and Codex through their adapters) and is asked to load no plugin, so the skill text goes in as text: see the next point. The other skills are plain files in the copy, which the agent reads with its file tool when a skill says to follow them.
- Skills are loaded on demand: the system prompt of every run lists the system skills with their descriptions and where their files are, not their text, and tells the agent to read the entry skill, `orchestrate` (for the run of a thread, a chat another chat's agent started, `thread` as well), before work beyond a direct answer. The others it reads when their description applies or a skill says to follow them. The first message of a run is `Follow clowdy:<skill>.`, a blank line, then the content. Whether the orchestrator asks the user is told by one sentence of its system prompt and by `ask_user`, which only a chat in the default mode has; a thread has neither, so it never asks.
- Project and user skills work alongside these. Plugin skills are namespaced, so a project skill never shadows one of ours.

## The skills

| Skill | Teaches |
| --- | --- |
| `orchestrate` | Entry skill of every orchestrator run: classify (question, small change, larger work), then understand, plan a task graph (stages as tasks inside a larger one, checklists for the steps one owner takes), work (itself, with the engine's own sub-agents for read-only research and disjoint edits, or through threads for coarse pieces, long-running work and independent checks), integrate, verify with commands that ran, record, report. References: threads, sub-agents, verification and probes, plan and sizing, workflows (when a workflow is the right tool: the rules, the six shapes that pay, the cost to state, what to do after the start), self-hosting. |
| `workflows` | How to write, validate, run and read a workflow: a JavaScript file that fans work out to worker agents (one chat per `agent()` call), is recorded call by call and goes on after a restart. The rules (validate first, a run is asynchronous so end the turn, deterministic script, prompts are the worker's whole input, restarts repeat a running call), the six `clowdy workflow` commands, the script's globals and options, one worked example, what to do when the run ends, and the limits. References: `authoring` (the format, `meta`, every global and option, the schema subset, bounds, determinism and how to write calls that survive a restart, errors), `patterns` (seven complete scripts: a pipeline then a check, fan-out then a synthesis, attempts then judges, a gate, loop until dry, writers in worktrees, resume after a failure) and `runs` (validate, start, the message that ends a run, status and history, states, repair and resume, stop, restarts, limits, archive and delete of the origin). Read on demand: a tool's description and the daemon's messages point to it. Every whole script in them (a fenced `js` block that starts with `export const meta`) is validated by `apps/daemon/test/workflows-skill.test.ts` through the daemon's own `workflow_validate`. |
| `thread` | The manual of a chat that is a thread: the first message is the whole brief, the last message of every turn is the report to the parent (the result first, in the form the work calls for, then what it ran and saw, then what is left), when to message the parent, and what a thread leaves to others. A thread's system prompt points to it beside `orchestrate`. |
| `servers` | How to read and write the launch files that list a project's dev servers and links (`.clowdy/launch.json`, `.claude/launch.json`): the merge and worktree rules, the fields of a server, a link (a `url` and no command), a port per worktree (`envFile` and `${env:NAME}`), the phrases the app shows when an entry cannot run and the fix for each. Every fenced `jsonc` block in it is read by the daemon's own reader in `apps/daemon/test/servers-skill.test.ts`. |
| `memory` | Clowdy memory: notes about the user (personal) and the Space that persist across chats, agents and computers. What to save and never save (secrets), the four types (`user`, `feedback`, `project`, `reference`), update instead of duplicate, verify a note before relying on it, descriptions written for recall, and the `clowdy memory` commands. The system prompt holds a short pointer to it and the notes' index. |
| `computer-use` | Routes website interaction to the embedded browser when available and explains the computer CLI, its observations and limitations. Runs receive a short pointer when the skill exists and the CLI tool is registered. |
| `chat-widgets` | How to draw a card, table, chart, node graph, schematic or HTML UI mockup in an answer (`clowdy-ui` for DIL data widgets, `clowdy-preview` for free-form live HTML mockups, and local Markdown images for workspace/temp images). References: `components` (full OpenDIL 0.5.1 vocabulary, recipes and limits) and `preview` (sandboxed HTML + Tailwind v4 + theme tokens + inline script guide). The user can turn it off in Settings > Chat (Widgets in answers) for all of their devices. It is the same switch as the skill's own in Settings > Skills. |

How they plug together: `orchestrate` coordinates work with Clowdy tasks and threads. A thread runs `orchestrate` too, plus `thread`. Modes determine whether the agent decides or asks the user. Each thread gets a self-contained brief and reports back to its parent.

## Tools and commands the skills may name

Bare names; the harness adds its prefix. Nothing else may appear in a skill. Git itself is plain `git` in Bash, the agent's own business. The Clowdy git commands are `clowdy git pr-attribution`, read before creating a commit or pull request (follow the turn's attribution instruction), and `clowdy git pr-create`, which opens a pull request where the repository uses the Clowdy GitHub App.

For computer use, the session may also provide `clowdy computer js` and `clowdy computer cleanup`. A disconnected or remote desktop can still refuse an operation.

`ask_user` (orchestrator in the default mode only) is the one tool. Tasks, threads, workflows, memory, images, chat reads and pull request attribution are shell commands: `clowdy task <command>`, `clowdy thread <command>`, `clowdy workflow <command>`, `clowdy memory <command>`, `clowdy image generate`, `clowdy chat read <id>` and `clowdy git pr-attribution`. Skills name them that way, never as `task_get`, `thread_spawn`, `workflow_run`, `chat_read` or `git_pr_attribution`. The commands: `get`, `list`, `link`, `create`, `update`, `comment`, `comments`, `archive`, `unarchive` for tasks, `spawn`, `tell`, `stop`, `wait`, `output`, `log`, `list` for threads, `validate`, `run`, `status`, `history`, `list`, `stop` for workflows, `list`, `read`, `write`, `delete` for memory (`write` and `delete` only in a root chat; none with memory off or no scope reachable), `generate` for images (only for an agent without an image tool of its own, while image generation is on), and `pr-attribution` for git. Each is a tool of the daemon marked as a shell command (`apps/daemon/src/runs/tools.ts`, `task-tools.ts`, `thread-tools.ts`, `workflow-tools.ts`, `chat-tools.ts`, `memory-tools.ts`, `image-tools.ts`); its options are the tool's fields in kebab case (`--timeout-seconds`, `--depends-on`, `--parent`), a text field also takes `--<name>-file <path>` (`-` reads stdin, so a brief or a description goes in a heredoc), a list takes comma-separated values, and `clowdy <group> <command> --help` prints them. An agent that cannot use the shell route has the task and memory tools as MCP tools with the same names and fields (`AgentSpec.taskTools`); the skills do not change for it, and the system prompt says so.

The fields come from the daemon's tool definitions (`apps/daemon/src/runs/`): `ask_user` takes the round’s independent `questions` in one call with `id`, optional `label`, `prompt`, `options` (each with `id`, `label`, optional `description`, `recommended: true` and `preview`) and optional `multiSelect`, a run has one open question card at a time, `clowdy task get` returns `activeRuns` (the runs working on a task, a chat's own run among them), the task it is inside, the tasks inside it and its latest comments, and `clowdy task list --ready` means not closed with every dependency closed (Done or Canceled). `apps/daemon/test/skills-vocabulary.test.ts` checks the tool names and the `ask_user` examples against the real tools, and every `clowdy task`, `clowdy thread`, `clowdy workflow`, `clowdy chat` and `clowdy git` command and option a skill writes against the daemon's shell commands.

## Authoring rules

- One folder per skill: `skills/<name>/SKILL.md` with front matter `name` (equal to the folder, lowercase, digits, hyphens) and `description` (one or two sentences on one line saying what it does and when to use it, at most 1,000 characters, no `<` or `>`). `allowed-tools` only if truly needed; no other keys.
- Body under 24 KB, target 80 to 200 lines. Put the critical rules first (compaction keeps only the first 5,000 tokens of a loaded skill). Move long checklists, templates and examples into `references/*.md` and link them with relative Markdown links; every reference must be linked from its `SKILL.md` or from another reference.
- Voice: imperative, concrete, English, no filler, no emojis. Short numbered steps and small templates over prose. One short worked example per skill.
- In skill bodies and references, wrap each optional cross-skill reference and only its dependent wording in `<!-- skill:name -->...<!-- /skill -->`. The daemon removes that span when the named skill is off and strips the markers otherwise. Keep the surrounding instructions meaningful without the span. Do not use markers in front matter; descriptions must stand alone. The daemon rejects unmarked references.
- Write for a user who may not be a programmer: what changed and why, tasks, risks, decisions. No git jargon in anything the agent tells the user.
- Say each thing once. Shared material lives in one skill; the others refer to it by name, never by path.
- Do not invent tools, daemon features or git machinery. Do not use Claude-only syntax (`$ARGUMENTS`, `${CLAUDE_*}`, `` !`cmd` ``, `context: fork`): Codex leaves it literal.
- Sub-agents may not have these skills in context, and a thread does not see its parent's conversation: whatever they need must be in the prompt or brief the orchestrator writes.

## Validate

```bash
bun run test          # bun scripts/validate.ts
bun run lint          # biome check
bun run typecheck
```

`scripts/validate.ts` checks the manifest name, front matter, size caps, links, orphaned reference files, Claude-only syntax, any tool-like name that is not in the list above (a removed tool name or a thread tool written as a tool fails), any `clowdy task`, `clowdy thread`, `clowdy workflow`, `clowdy chat` or `clowdy git` command that is not one of the commands above, plus words of removed features (a `--append` of `task update`, for one). Run it after every edit to a skill.
