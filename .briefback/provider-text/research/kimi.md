# Kimi

Not on `PATH` (`zsh -ilc`). Source read from the npm tarball `@moonshot-ai/kimi-code@2.8.1` (`dist/main.mjs`), unpacked under `/tmp`, scripts not run. Earlier unsigned probe: `kimi acp`, and `session/new` returns `-32000` until login (`.briefback/chinese-agents/research/kimi-code.md`, `apps/daemon/src/providers/kimi.ts`). No `--help` this pass, no model call.

## Standing instructions

ACP `initialize` in that file advertises `sessionCapabilities` `list`, `resume`, `close`, `delete`, `fork`, `additionalDirectories`. No `systemPrompt`. No `title`. `new_session` has no system-prompt argument.

CLI `createProgram()` flags include `-p` / `--prompt`, `--output-format text|stream-json`, `-m` / `--model`, `-y` / `--yolo`, `--auto`, `--plan`, `--skills-dir`, `--agent`, `--agent-file`, `--add-dir`. No `--system-prompt`, no `--no-session`, no tool switch.

Instruction files, from the same source: `AGENTS.md` under `~/.kimi-code`, `~/.agents`, the project's `.kimi-code/AGENTS.md`, and the project's `AGENTS.md`. Those are project data. `KIMI_CODE_HOME` overrides the data dir (otherwise `~/.kimi-code`). Pointing it at a temp dir also drops the login, so it is not a per-session instruction channel on top of the person's account.

`--agent-file` was not traced far enough to say whether its prompt replaces or appends. Unchecked.

Pick the first-message preface.

## One-shot

```
kimi -p "<prompt>" --output-format text -m <model>
```

That prints. It does not turn tools off, does not skip `AGENTS.md`, and does not take a system prompt. An empty `KIMI_CODE_HOME` would skip the person's files and also the person's login. Not a recipe. Not a local model in the flags that were read (the model flag selects a Kimi model). Not run.

## Titles

`autoSessionTitle` in config, default on. The title is `fetchChatTitle` against the Kimi tools URL, and only for the OAuth catalog provider. Telemetry event `session_title_generation_finished`. The ACP side sends `sessionInfoUpdateNotification(sessionId, title)`. That is a separate HTTP call, not a truncation.

No ACP or CLI flag to turn it off. The switch is `autoSessionTitle` in the data dir's config, which is the person's file unless `KIMI_CODE_HOME` is set.
