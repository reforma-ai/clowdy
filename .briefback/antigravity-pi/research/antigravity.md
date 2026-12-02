# Google Antigravity

## Protocol and setup

Google documents Antigravity CLI as a separate agent runtime, distinct from Gemini CLI. `agy acp` is its first-party ACP v1 JSON-RPC server over stdio; the client starts it in the workspace. The changelog dates initial ACP server support to CLI v1.5.0 (2026-11-04). Google lists CLI installation on macOS, Linux and Windows; the documented defaults are `~/.local/bin/agy` on Unix-like platforms and a user-local `agy/bin` on Windows. Verify binary discovery and actual supported architectures on each target.

Sign in interactively with `agy` or `agy acp --login`, including terminal code entry over SSH. Documented ACP auth also includes personal and enterprise OAuth, `GEMINI_API_KEY` and Google Cloud credentials. Clowdy's implementation should not claim in-app ACP authentication works until its flow is implemented and tested; an external sign-in is an initial possibility.

## Capabilities and constraints

Google documents streamed tool calls and diffs, permission requests, images, session model and thinking options, cancel, and session load/resume. Permission rules may automatically allow or deny actions without a client prompt. It lists default, accept-edits, and plan modes; test whether the actual ACP `mode` semantics and Clowdy presets align. Third-party models are documented as available only to named editor clients, whereas Gemini models are available in all clients: do not promise a user's complete IDE model list in Clowdy.

Antigravity has subagents, but neither the CLI's ACP events nor Clowdy child-run mapping were tested here. ACP support does not establish that the IDE's native threads appear in Clowdy. The documentation says HTTP MCP servers configured by a client require `--process-per-session`; verify this and task/thread tooling in the actual daemon environment.

## Clowdy fit

Inference from `catalog.ts` and `v1.ts`: a provider module could declare program `agy` with binary args `['acp']` and use the existing v1 path; the registry already accepts arbitrary custom ACP commands. First verify a disposable initialized session, signed-out behavior, permission decisions, sessions and cancellation, then an authenticated representative task. Add account/model discovery, compact and subagent support only where independently demonstrated. Avoid claiming compatibility based on command syntax alone.

## Sources (accessed 2026-12-02)

- [Google: ACP integration and authentication](https://antigravity.google/docs/ide/extensions/acp)
- [Google: ACP CLI](https://antigravity.google/docs/cli/acp)
- [Google: CLI v1.5.0 changelog](https://antigravity.google/docs/changelog?ide=eclipse&tab=extensions)
- [Google: installation](https://antigravity.google/docs/cli/tutorial)

## Not checked

No Antigravity CLI on login PATH; no live handshake, account, models, permissions, native children, or Clowdy flow was run. The current Google documentation is not evidence that an older installed binary supports ACP.
