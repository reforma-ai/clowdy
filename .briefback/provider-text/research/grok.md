# Grok

Version this pass: `grok` 1.0.98 (`11c359439e88`), Mach-O at `/opt/homebrew/lib/node_modules/@xai-official/grok/bin/grok-native`. Commands: `--help`, `grok agent --help`, `grok agent stdio --help`. Strings were read from the binary. The binary was not asked to call a model.

ACP `initialize` used `grok agent stdio --leader-socket <temp>` with `GROK_HOME` and `HOME` under `/tmp`. `--no-leader` is on `grok agent`, not on `grok agent stdio` (the first probe's stderr said unexpected argument). The default leader socket is `~/.grok/leader.sock`. The temp socket was used so this process did not attach to the person's leader.

`initialize` returned protocol 1, `authMethods` `grok.com`, `loadSession`, prompt image and embeddedContext, MCP http and sse, `sessionCapabilities` `list`, `resume`, `close` only. No `systemPrompt`. `_meta` keys: `x.ai/fs_notify`, `x.ai/hooks`, `x.ai/capabilities.toolOverrides`. No `session/new`.

Earlier note `.briefback/provider-capabilities/research/grok.md` (2026-12-02) was written when the binary was absent and cited the docs. The binary is installed now. The append versus replace wording below is from the binary, not from that page.

## Standing instructions

Binary strings, next to the session field table:

- `rules`: extra rules appended to the system prompt. CLI alias `--rules` / `--append-system-prompt`.
- `systemPromptOverride`: replacement system prompt. CLI `--system-prompt`, `--system-prompt-file`, `--system-prompt-override`. If the value is not a file, it is used as text.
- `agentProfile`: a name or JSON.

These are `_meta` fields on the session, not an advertised `sessionCapabilities.systemPrompt`. Whether `session/new` accepts them, and whether `session/resume` keeps them, was not sent. A signed-in check is still required.

CLI flags are per process. They do not write a config file by themselves. `GROK_HOME` moves the profile for one run.

Pick `_meta.rules` for chats, once a signed-in session shows it sticks, and send it on resume the way Antigravity's append is sent. Use `--system-prompt` only when the agent's prompt should be replaced. Until the live check, chats stay on the preface.

## One-shot

From `grok --help`:

```
grok -p --output-format json --model <model> \
  --system-prompt "<text>" \
  --disallowed-tools <names> --disable-web-search \
  --no-memory --no-plan --no-subagents \
  --permission-mode plan --sandbox
```

`-p` / `--single` prints the response and exits. `--prompt-file` and `--prompt-json` exist. `--output-format` is `plain|json|streaming-json|streaming-messages-json|stream-json`. `--json-schema` exists. `-m` / `--model` and `--reasoning-effort` exist. `--tools` is an allow list. `--deny` exists.

Not qualified:

- Whether `-p` writes a session under `GROK_HOME` was not run.
- An empty `--tools` was not run, so "no tools" is an allow-list flag, not a measured empty set.
- No local-model flag in `--help`.

## Titles

The binary contains the protocol string `session_info_update`. It does not contain `title_generation`. That does not prove titles are off. A turn was not run, so whether Grok emits a title, and whether that is a truncation or a model call, is unchecked.
