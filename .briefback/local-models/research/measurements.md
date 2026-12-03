# What was run

Date: 2026-12-02. Worktree `kachurun/local-models-research`. Installs, the fake server and the ACP transcripts stayed in `/tmp/clowdy-lm-probe`. The user's home was not the `HOME` of any of these processes. Afterwards `~/.config/opencode` was about 48 days old, `~/.local/share/opencode` and `~/.local/state/opencode` about 17 hours old, and `~/.pi` was absent.

Node on the machine: `v22.16.0`. Pi's package asks for `>=22.19.0`. npm printed `EBADENGINE`. The binary still ran.

## Install

Each prefix had its own npm cache. No `-g`.

```text
npm install --prefix /tmp/clowdy-lm-probe/opencode1 opencode-ai@1.19.6
npm install --prefix /tmp/clowdy-lm-probe/opencode2 @opencode/cli@2.4.3
npm install --prefix /tmp/clowdy-lm-probe/pi pi-acp@0.0.35 @earendil-works/pi-coding-agent@1.7.0
```

npm skipped OpenCode's `postinstall` (allow-scripts). Running `node postinstall.mjs` inside each package downloaded a Mach-O arm64 binary named `opencode.exe`. The `.bin/opencode` symlink points at it. `@opencode/cli`'s binary is about 240 MB.

```text
opencode1: 1.19.6
opencode2: opencode v2.4.3
pi:        1.7.0
pi-acp:    0.0.35
```

Registry latest on that date matched those versions: `opencode-ai` 1.19.6, `@opencode/cli` 2.4.3, `pi-acp` 0.0.35, `@earendil-works/pi-coding-agent` 1.7.0.

## Fake server

`/tmp/clowdy-lm-probe/fake-openai.mjs`, bound to `127.0.0.1` on an ephemeral port. `GET /v1/models` returns `fake-local`. `POST /v1/chat/completions` streams. A prompt containing `DELAY` holds the stream about 25s. A prompt that asks to run `echo probe-ok` returns one tool call whose name is taken from the request (`shell` or `bash`). A later message with a tool result returns the text `tool-result-seen`. Anything else returns `pong`.

The script treats any earlier user message that mentions `echo probe-ok` as a fresh tool request. That made one OpenCode 1 `/compact` call return `no-tools-advertised` when the tools array was empty. That row is not evidence about compaction.

## OpenCode config that isolated the model

v2 file, also passed as `OPENCODE_CONFIG_CONTENT`. Schema `https://opencode.ai/config.json` uses `providers` (plural) and `settings.baseURL`.

```json
{
  "model": "local/fake-local",
  "disabled_providers": ["opencode"],
  "providers": {
    "local": {
      "package": "@ai-sdk/openai-compatible",
      "settings": { "baseURL": "http://127.0.0.1:<port>/v1", "apiKey": "local" },
      "models": { "fake-local": { "name": "Fake local", "limit": { "context": 8192, "output": 1024 } } }
    }
  }
}
```

Environment: `OPENCODE_DISABLE_AUTOUPDATE`, `OPENCODE_DISABLE_MODELS_FETCH`, `OPENCODE_DISABLE_PROJECT_CONFIG`, `OPENCODE_DISABLE_CLAUDE_CODE`, `OPENCODE_DISABLE_FREE_MODELS`, plus a private `HOME` and `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME`. Working directory `/tmp/clowdy-lm-probe/work`, not the repo.

```text
opencode models --standalone
local/fake-local
```

Without `disabled_providers` and `OPENCODE_DISABLE_FREE_MODELS`, v2 also listed many `opencode/*-free` models. `--standalone` is valid on `models` and rejected by `opencode acp` (`Unrecognized flag: --standalone`). The first ACP attempt passed that flag and `initialize` then timed out because the process had already exited.

v1 uses `provider` (singular), `npm`, and `options.baseURL`. `opencode models --pure` still listed `opencode/*-free` plus `local/fake-local`. `OPENCODE_DISABLE_FREE_MODELS` did not remove them.

## Pi config

`PI_CODING_AGENT_DIR` pointed at a temp dir. `models.json`:

```json
{
  "providers": {
    "local": {
      "baseUrl": "http://127.0.0.1:<port>/v1",
      "api": "openai-completions",
      "apiKey": "local",
      "models": [{
        "id": "fake-local",
        "name": "Fake local",
        "reasoning": false,
        "input": ["text"],
        "contextWindow": 8192,
        "maxTokens": 1024,
        "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 }
      }]
    }
  }
}
```

`PI_OFFLINE=1 pi --list-models`:

```text
provider  model       context  max-out  thinking  images
local     fake-local  8.2K     1.0K     no        no
```

That header matches the regex in `pi-models.ts`. With `reasoning: true` and a `thinkingLevelMap`, the ACP `thought_level` values were `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`.

## ACP, shared client

JSON-RPC over stdio, one message per line. `initialize` with `protocolVersion: 1` and Clowdy's v1 client shape: no filesystem, no terminal. Then `session/new` with `cwd` and `mcpServers: []`. Prompts were a plain "say pong", a tool prompt, and the cases below. Permission requests were answered Allow once unless a probe says otherwise.

### OpenCode 1.19.6, `opencode acp --pure`

- `protocolVersion` 1, agent OpenCode 1.19.6, auth `opencode-login`
- Capabilities: `loadSession`, mcp http and sse, prompt `image` and `embeddedContext`, session `close`, `fork`, `list`, `resume`
- No `_meta.steering`
- Config: model (hosted free models plus `local/fake-local`), mode `build` / `plan`
- Plain prompt `end_turn`, usage all zeros, text `pong`, message id on the chunk
- Tool `bash`, then text `tool-result-seen`. No permission request until the config set `permission.bash` to `ask`. With that, one `session/request_permission` for `echo probe-ok`, options Allow once, Always allow, Reject.
- `/compact` was not a clean measurement (the fake server answered from history). Available commands were `customize-opencode`, `init`, `review`, with no `compact`.
- `session/set_title` → -32601
- Cancel notification during `DELAY` → `stopReason: "cancelled"`
- `session/resume` returned the same session id
- `session/fork` returned a new session id

### OpenCode 2.4.3, `opencode acp`

- `protocolVersion` 1, agent OpenCode 2.4.3, auth `opencode-login`
- `_meta.steering.supported: true`
- Capabilities: `loadSession`, mcp http true and sse false, prompt `image` and `embeddedContext`, session `additionalDirectories`, `close`, `delete`, `fork`, `list`, `resume`. Capability `_meta`: `{ "opencode/child-session-updates": true }`
- Config: model `local/fake-local` only, mode `build` / `plan`. No `thought_level`. No `sessionCapabilities.title`.
- Plain prompt `end_turn`, usage all zeros, text `pong`, message id `msg_…`. Those zeros are withdrawn below: the stream chunks carried no `usage`.
- `session_info_update.title` arrived during the turn. The string was the stand-in side call (`pong`, or `no-tools-advertised` when that call had an empty tools array).
- Tools the model was offered: `edit`, `glob`, `grep`, `question`, `read`, `shell`, `skill`, `subagent`, `webfetch`, `websearch`, `write`, `execute`
- Permission config `{action: "bash", effect: "ask"}` produced no request. The same shape with action `shell` produced:

```text
session/request_permission
  tool.name shell
  tool.kind execute
  tool.rawInput {"command":"echo probe-ok","cwd":"/tmp/clowdy-lm-probe/work"}
  options Allow once (allow_once), Always allow (allow_always), Reject (reject_once)
```

The tool then completed and the model said `tool-result-seen`.

- `_session/steering` during `DELAY`, with `_meta.steering.idleBehavior: "promptRequired"`, returned `{outcome: "injected"}`
- `session/cancel` as a notification → `stopReason: "cancelled"`
- `session/cancel` as a request (with an id) → -32601, and the prompt kept running
- `session/resume` was not repeated on v2; v1 of the same capability succeeded. v2 advertises `resume`.
- `session/fork` with only `sessionId` and `cwd` returned a new id (`ses_dc70b35dcffe1DU0RAy3XAH9KQ` from `ses_dc70b3687ffetk5tKzDdijwr54`). The same call with `_meta.jetbrains.air.fork = {version: 1, messageId: "missing"}` also returned a new id.
- Prompt `/compact` → `end_turn`, usage null, two `session_info_update`s, no tool call. `_meta` was not saved on that run. The repeat below shows those updates are the compaction marker.
- A `question` tool call became another permission request, `kind: "other"`, `rawInput.questions` holding "Pick a color" / Red / Blue, and the same Allow once / Always allow / Reject options. Rejecting it failed the tool and the prompt stopped `cancelled`. Allowing it made the stand-in call `question` again. The prompt then failed:

```text
Internal error: Compaction summary did not match the required template
errorName: compaction.failed
```

The two model calls with an empty tools array in that turn were answered `pong`. That is the failure mode, on a transcript the probe had already spun. It is not a clean compact of a normal chat.

### Pi, `pi-acp` with `PI_ACP_PI_COMMAND`

- `protocolVersion` 1, agent pi-acp 0.0.35, auth `pi_terminal_login` (`--terminal-login`)
- No steering meta
- Capabilities: `loadSession`, mcp http false and sse false, prompt `image` true, `audio` false, `embeddedContext` false, session `list` and `delete` only
- Legacy models: `local/fake-local`. Config: `model`, `thought_level` current `off` (only `off` while `reasoning` was false)
- Plain prompt text `pong`. `usage_update` `used: 1335`, `size: 8192`, then `1336` / `8192`
- Tool `bash` `echo probe-ok`, then `tool-result-seen`, usage `1373` / `8192`. No permission request.
- Available commands included `compact`, `autocompact`, `export`, `session`, `name`, `steering`, `follow-up`, `changelog`
- `/compact` → internal error `pi compact failed: Nothing to compact (session too small)`
- `session/set_title` → -32601
- Cancel notification → `cancelled`
- `session/load` ok
- `session_info_update` carried a `title` key. The saved transcript did not keep the string.

### Pi RPC, `pi --mode rpc --no-session`

This is what `pi-acp` drives, and what the reference app drives directly. It is not the ACP Clowdy speaks.

```text
get_state                         success, model fake-local, thinkingLevel off
get_available_models              [{provider: local, id: fake-local, reasoning: false}]
get_available_thinking_levels     {levels: ["off"]}
prompt "say pong"                 {disposition: "started"}
steer during a DELAY prompt       {disposition: "queued"}
abort                             success
compact                           success false, "Nothing to compact (session too small)"
```

Events were `agent_start`, `turn_start`, `message_start`, `message_end`, `turn_end`. No ACP `usage_update` on this channel. The adapter is what turns those events into `used` / `size`.

## Local servers

No install, and no download. A one-second `curl` to each default:

```text
000  http://127.0.0.1:11434/api/tags
000  http://127.0.0.1:1234/v1/models
000  http://127.0.0.1:8080/v1/models
```

`000` means nothing accepted the connection. A real trial needs the owner to install one server and one model. An 8B Q4 GGUF is on the order of 5 GB; a 14B Q4 is on the order of 9 GB. Those sizes were not measured here.

## Usage and compact, repeated

The first fake server never put `usage` on a streamed chunk. OpenCode's request included `stream_options: {include_usage: true}`. The server was then changed to put `{prompt_tokens: 12, completion_tokens: 5, total_tokens: 17}` on the last chunk, and one new OpenCode 2 session said `pong` and then `/compact`.

```text
prompt usage: inputTokens 12, outputTokens 5, totalTokens 17
usage_update: used 17, size 8192, cost {amount: 0, currency: USD}
session_info_update.title: pong
/compact stopReason: end_turn, prompt usage null
_meta["opencode/compaction"]:
  {status: started, reason: manual, messageId: msg_…}
  {status: failed, reason: manual, error: {type: compaction.failed,
     message: Compaction summary did not match the required template}}
```

`size` 8192 is the `limit.context` in the config, not a number the server sent. This matches the OpenCode ACP doc recorded in `.briefback/provider-capabilities/research/opencode.md`: usage updates, and a compaction marker in `_meta` when the client does not advertise session compaction. The template failure is the part that doc left open.

## Left unmeasured

- An image prompt, despite both agents advertising `image`
- A real stdio MCP server, including Clowdy's `ask_user`
- OpenCode `thought_level` on a model with `reasoning.supported: true`
- Whether the forked session contains the parent transcript
- OpenCode 2 `session/set_title` and `session/resume` as their own calls (resume was measured on 1.19.6, and 2.4.3 advertises it)
- `OPENCODE_DB` and `OPENCODE_CONFIG_DIR` as the isolation variables, as opposed to a private `HOME`
- Any prompt against Ollama, LM Studio, or llama.cpp
