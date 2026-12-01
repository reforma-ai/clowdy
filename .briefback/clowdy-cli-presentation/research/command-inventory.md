# Agent-facing Clowdy CLI: inventory and presentation constraints

## What is exposed

The daemon exposes session-specific tool definitions with `GET /cli/tools`; `clowdy` maps each tool name into a group and command, parses its schema, and submits it to the same bridge as a tool call (`apps/daemon/src/cli/clowdy.ts`, `args.ts`, `engine/acp/bridge.ts`). Help comes from those definitions. `apps/daemon/src/runs/tools.ts` selects tools for the run. The current session's `clowdy --help` listed the first 24 below, while `worktree name` is conditional. The local `origin/next` also defines the workflow group. Consequently counts are a catalog for these two revisions, not a guarantee for every session.

| Group | Commands | Inputs and result to consider |
| --- | --- | --- |
| task (12) | `get`, `list`, `comments`, `location-add`, `location-update`, `location-remove`, `link`, `create`, `update`, `comment`, `archive`, `unarchive` | IDs/keys, titles, statuses, filters, locations, descriptions and Markdown comments; results vary from lists and task details to changed objects or confirmation. `archive` and `unarchive` can take multiple tasks. |
| thread (7) | `spawn`, `tell`, `stop`, `wait`, `output`, `log`, `list` | Thread ID, role/title, task links, prompt or message, execution mode and timeouts; spawn returns thread ID/title/state; output/wait provide state and latest output, log/list return collections; stop returns state. |
| chat (5) | `read`, `find`, `field`, `search`, `tell` | Chat ID, query, paging or message. Read/find/field may return paginated or fragmented content; tell reports delivery. |
| worktree (1, conditional) | `name` | New branch name; only a chat whose own worktree has an eligible placeholder branch gets this tool. |
| workflow (6, `origin/next`) | `validate`, `run`, `status`, `history`, `list`, `stop` | Source text, source path or stored name, optional JSON args, run ID and pagination; validation returns issues, run returns ID/state, status/history/list return state and bounded data, stop returns state/change. |

At `origin/next`, the worker-only `workflow_result` accepts a structured result but has no CLI declaration (`worker-tools.ts`), and `ask_user` is a separate tool. Task operations may be exposed through MCP instead of the CLI depending on agent's `taskChannel`; chat/thread/workflow are CLI in that revision (`runs/tools.ts`). Avoid counting `workflow_result` as `clowdy workflow result`.

## Shell and output shapes

- The shim is on the agent's PATH; `"$CLOWDY_CLI"` provides the absolute executable when PATH changes (`cli/shim.ts`, `runs/prompts.ts`). A repository's `./clowdy` is a separate developer CLI, not evidence of a session operation.
- Flags derive from a JSON schema, have kebab-case names, accept `--name=value` or separate words, and can include arrays and negated booleans (`cli/args.ts`). Some strings can be loaded through `--name-file`, stdin via `-`, heredoc or pipe; the shell text may contain only a path or no literal content. Shell quotes and operators matter, and executable substitutions or compound commands cannot be interpreted by splitting on whitespace.
- Default success prints the tool's text, often JSON; `--json` wraps success as `{ok:true,result:...}` and failure as `{ok:false,error:{code,message}}` on stdout, also emitting error text on stderr. Without it, errors are on stderr. Exit codes 0/1/2/4 mean completed/refused/usage/unreachable (`cli/clowdy.ts`). Shell redirection, pipelines, compound expressions and truncation can change what the renderer receives or what a shell status means.
- `task comment` returns the comment and total, duplicating the Markdown supplied by the call; `thread spawn` may include a long prompt supplied as heredoc, while `chat read` and `workflow history` can produce large or fragmented outputs. A display based solely on guessed output or a partially streamed string must preserve errors and distinguish unknown from success.
- The current `ToolCard.tsx` takes `command`/`cmd` on terminal-class tools and displays `$ command` followed by output. `toolView.ts` identifies generic terminal names; it does not recognize Clowdy operations individually. `NoteLine.tsx` separately handles background-command notifications.

## Evidence and limitations

`clowdy --help`, group help and specific `task comment`, `thread spawn`, `chat read` help were read from the running session. `apps/daemon/test/cli.test.ts` exercises real bridge/CLI examples including heredoc, paginated and fragmented chat content and thread operations; tests were read, not run. The checkout was at `cc7ded96a2caeb08b2fb03224a65c449c0311667`; `origin/next` at `3718d2a2a68462ffea9a689059cbf9d3f3072b88` was inspected with `git show`, without changing the checkout. No production event sampling, provider-specific shell representations, Windows shell behavior or traffic frequency was investigated. The count excludes arbitrary developer commands and future extensions; dynamic session discovery is authoritative at invocation time.
