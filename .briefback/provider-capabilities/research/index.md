# Provider capabilities

Research only, for `CLO-463`. Snapshot 2026-12-02 on the worktree `clowdy/dev`. No production files were edited, no tests were run, and no sign-in was started.

This is the initial research snapshot, not a description of the final implementation. Later disposable CLI probes and changes are recorded on `CLO-463`. OpenCode, Gemini, and omp gained model discovery; Gemini gained legacy model and permission selection; omp gained compact support; and Hermes gained edit-policy presets and compress support. Hermes v0.23.3 compressed a resumed 30-message session to 12 using a local mock model. Real account behavior, real model responses, and reloading the compressed transcript remain unverified.

## Question and scope

Which capability gaps for the nine registered agents are backed by a live handshake or by current primary docs, and which of those Clowdy can already apply without a new engine concept?

In scope: `claude`, `codex`, `cursor`, `opencode`, `gemini`, `copilot`, `grok`, `omp`, `hermes`. Emphasis on the six modules that are only a launch spec.

Out of scope: new products in `CLO-431` (Pi, Kimi Code, Qwen Code). OpenCode stays the existing registration. No implementation.

## Summary

Clowdy already applies three session controls whenever a `session/new` reply includes select options: category `model`, category `thought_level`, and category `mode`. It reads images, extra folders, system prompt, resume versus load, and usage updates from what the agent advertises. It does not call `session/set_mode`, `session/set_model`, or `authenticate`. A v1 agent cannot fork, even though the SDK method `session/fork` exists. Setting `fork: true` on a v1 spec would show Fork and then refuse it.

The six spec-only CLIs were not on the login `PATH` this machine uses for agents. Their pages are docs and upstream source, not probes. Cursor was probed: `cursor-agent` `2026.12.02-5c6ebdc` speaks ACP 1, lists 49 model families, and offers session modes `agent`, `plan`, and `ask` as a category-`mode` option. It does not advertise fork.

Do not map every vendor `mode` onto Clowdy's four permission presets. Several vendors use that field for plan, for an agent persona, or for a different id than the permission policy.

## Topic pages

- [discovery.md](discovery.md) — what the running session already learns, and what still has to be declared
- [gaps.md](gaps.md) — ranked changes worth making, and the ones that would be wrong
- [opencode.md](opencode.md), [gemini.md](gemini.md), [copilot.md](copilot.md), [grok.md](grok.md), [omp.md](omp.md), [hermes.md](hermes.md) — the six spec-only agents
- [installed-three.md](installed-three.md) — Claude Code, Codex, and the Cursor probe

## Important files

- `apps/daemon/src/providers/builtin.ts` — `PROVIDERS`, nine agents
- `apps/daemon/src/providers/opencode.ts`, `gemini.ts`, `copilot.ts`, `grok.ts`, `omp.ts`, `hermes.ts` — launch specs only
- `apps/daemon/src/engine/acp/catalog.ts` — `AgentSpec` fields a module can set
- `apps/daemon/src/engine/acp/conversation.ts` — `applyChoices` (`model`, `thought_level`, `mode`)
- `apps/daemon/src/engine/acp/v1.ts` — the protocol those six, and Cursor, are spoken with
- `apps/daemon/src/engine/acp/probe.ts` — `initialize` plus `session/new`, no prompt; prints mode ids and option ids, not choice values
- `apps/daemon/src/providers/types.ts` — optional `read`, `login`, `models`, `permissions`

## Open questions

- What the six installed binaries actually return. None were on `PATH`.
- Whether Gemini's `main` still returns `models` plus `unstable_setSessionModel`, or has since added category `model`. The fetched `acpSession.ts` has `setModel` and no `configOptions`.
- Whether Grok's current binary also sends category `mode` / `model`, or only `session/set_mode` and `session/set_model` as the docs say.
- Whether Cursor's mode `ask` asks before tools, or is a read-only chat mode. The probe did not send a prompt.
- Whether OpenCode's `session/fork` honors a message id. The docs describe a whole-session fork, not Clowdy's cut point.
- Hermes `VALID_REASONING_EFFORTS` string list. The adapter offers `default`, `none`, and that constant. The constant was not opened.

## Assumptions and limits

- Provider modules were read from this worktree. The status at the start of the chat did not mark `apps/daemon/src/providers` modified. Git was not run again.
- Login `PATH` came from `zsh -ilc`, plus the usual install folders in `Discovery`. A binary that exists only inside a GUI app bundle would be missed. `~/.config/opencode` and `~/.copilot` exist; their files were not read.
- Upstream pages were fetched on 2026-12-02. `main` can move. No local package version was available for the six.
- Cursor `session/new` ran with `CURSOR_CONFIG_DIR` pointed at an empty temp directory, which was deleted. No prompt, no `authenticate`. The model-family call used the real environment and did not open a session.
- Earlier map `.briefback/provider-parity/research/` did not open vendor docs or CLIs. This directory does not replace that architecture map.
