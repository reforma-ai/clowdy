# OpenCode

Not on `PATH`. `@opencode/cli@2.4.4` on npm is a stub (`bin` `opencode.exe`, `postinstall.mjs`). The platform package `@opencode/cli-darwin-arm64@2.4.4` is about 232 MB unpacked. It was not downloaded. `postinstall.mjs` was not run. No `--help`, no model call.

Daemon code already sends layered config through `OPENCODE_CONFIG_CONTENT` (`apps/daemon/src/providers/opencode.ts`), measured on 2.4.3: it layers over global rules and does not beat another agent's rules. Earlier capability note: `.briefback/provider-capabilities/research/opencode.md` (2026-12-02, no binary).

## Standing instructions

ACP, from the 2026-12-02 note and from the ACP docs page fetched this pass (`https://opencode.ai/docs/cli/acp/`, the HTML has no `systemPrompt` and no `system prompt`): session capabilities include fork, list, resume, close, delete, additionalDirectories. No standard system-prompt capability. When OpenCode renames a session it sends `session_info_update` with the title.

Config schema fetched from `https://opencode.ai/config.json` (docs, not a running binary):

- `instructions`: array of paths or URLs, "additional paths or URLs supplying ambient instructions". That is extra text, not a replacement.
- `agent.<id>.prompt`: a string. Agent docs say later scalar values replace earlier ones. Treat `prompt` as that agent's prompt, replaced by the later layer. Not executed, so this pass did not watch a model receive it.
- Instruction files: `AGENTS.md` from the global config dir down to the project, plus a `CLAUDE.md` fallback (`https://opencode.ai/docs/rules/`). Those are the person's files.

`OPENCODE_CONFIG_CONTENT` is an environment variable for one process. It does not write `opencode.json`. A new process needs the variable again. A resume inside the same process keeps it. Point `instructions` at a file under Clowdy's temp dir.

Pick that `instructions` entry for chats. Use `agent.build.prompt` (or whichever agent the session uses) only when the agent's own prompt should be replaced.

## One-shot

Docs (`https://opencode.ai/docs/cli/`): `opencode run "Explain this repository"` submits a prompt without the TUI. The page does not list `--format`, a tool switch, a no-session switch, or a flag to ignore the user's config. `--standalone` uses a private server instead of the shared per-user server. That is the closest isolation flag on the page, and it was not run.

Local models are a `provider` entry in the same schema (custom provider, base URL). The schema allows it. A one-shot command that uses only a temp provider and no tools was not found, because `--help` was not run.

Do not qualify this as a recipe until the binary's `--help` is read.

## Titles

Schema: `agent.title` is a hidden maintenance agent (agents docs: compaction, title, and summary cannot be selected). `small_model` is deprecated and described as the model "for tasks like title generation" in `provider/model` form. `AgentConfig.disable` is a boolean, so `agent.title.disable: true` is the schema's off switch. Not run.

Clowdy's `chatTitle` setting cannot suppress this. `opencode.ts` says OpenCode does not advertise `sessionCapabilities.title`, so Clowdy does not send `session/set_title`, and OpenCode still titles. The docs agree that a generated title arrives as `session_info_update`.
