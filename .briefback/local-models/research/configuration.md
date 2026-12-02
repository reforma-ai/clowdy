# One step from a running server to a chat

The person already has the server. Clowdy detects it, lists the models, and passes the chosen one on the agent's environment at launch. It does not edit `~/.config/opencode`, `opencode.json` in the project, or `~/.pi/agent`.

## Detect

Try the three defaults, then let a typed base URL cover any other port. None of these were listening on this machine.

| Server | Probe | Model list | OpenAI base URL to hand the agent |
| --- | --- | --- | --- |
| Ollama | `GET http://127.0.0.1:11434/api/tags` | `models[].name` | `http://127.0.0.1:11434/v1` |
| LM Studio | `GET http://127.0.0.1:1234/v1/models` | `data[].id` | `http://127.0.0.1:1234/v1` |
| llama.cpp (`llama-server`) | `GET http://127.0.0.1:8080/v1/models` | `data[].id` | `http://127.0.0.1:8080/v1` |

A connection refused is "not running", not an error card. A 200 with an empty list is "running, no model loaded". The typed URL is the same `GET /v1/models` (Ollama's native `/api/tags` only when the port is 11434 and that path answers).

The api key is a dummy. Both agents require one, and these servers ignore it. The probe used `local`. Pi's own Ollama example uses `ollama` (`docs/models.md` in `@earendil-works/pi-coding-agent@1.7.0`).

## OpenCode 2, the launch

Clowdy starts `opencode acp` (no `--standalone`). The process environment carries:

- `OPENCODE_CONFIG_CONTENT` — the JSON below, one provider, one model
- `OPENCODE_DISABLE_PROJECT_CONFIG=1` — skip `opencode.json` in the working tree
- `OPENCODE_DISABLE_AUTOUPDATE=1` — already in the provider's `managedEnv`
- `OPENCODE_DISABLE_MODELS_FETCH=1` and `OPENCODE_DISABLE_FREE_MODELS=1`
- `OPENCODE_DISABLE_CLAUDE_CODE=1` — the probe set this so a Claude install on the machine could not become a second provider

```json
{
  "$schema": "https://opencode.ai/config.json",
  "model": "local/<id>",
  "disabled_providers": ["opencode"],
  "permissions": [
    { "action": "shell", "resource": "*", "effect": "ask" },
    { "action": "edit", "resource": "*", "effect": "allow" },
    { "action": "webfetch", "resource": "*", "effect": "ask" },
    { "action": "external_directory", "resource": "*", "effect": "ask" }
  ],
  "providers": {
    "local": {
      "name": "On this Mac",
      "package": "@ai-sdk/openai-compatible",
      "settings": { "baseURL": "<base>", "apiKey": "local" },
      "models": {
        "<id>": {
          "name": "<id>",
          "limit": { "context": 8192, "output": 4096 },
          "capabilities": { "tools": true }
        }
      }
    }
  }
}
```

`<id>` is the id from `/v1/models` or Ollama's tag name. The model option Clowdy then selects is `local/<id>`. `disabled_providers: ["opencode"]` is what kept the picker to that one id. The free-model variable alone did not, on v1.

`effect` follows Clowdy's preset, not OpenCode's `build` / `plan` mode. Those modes are a way of working. Mapping them with `modePermissions` would not change approvals.

| Clowdy preset | `shell`, `webfetch`, `external_directory` | `edit` |
| --- | --- | --- |
| ask | `ask` | `ask` |
| accept-edits | `ask` | `allow` |
| full | `allow` | `allow` |

`ask` is the default worth shipping. The client-side default today is `full` (`clientPermissions`), and `full` answers every request with allow, so a person who never opens the preset would see no card even though OpenCode asked. The provider has to declare `permissions` and default it to `ask`.

The action name is `shell` on v2 and `bash` on v1. A v1 config with `permission.bash: "ask"` did raise a card. Shipping v1 would need that older object, and it would still list hosted models.

This config was enough at launch. A reference app also PATCHes `/api/session/:id` after `session/new` because v2 keeps a permission list on the session. We did not need that for the first prompt. A preset change in the middle of a chat might. If a live switch does not take effect from a new `OPENCODE_CONFIG_CONTENT` (the process is already up), the session PATCH is the second door, and it is not ACP.

`limit.context` is the ring's `size`. The probe set 8192 and `usage_update.size` came back 8192. `used` is whatever the server puts in the stream usage, which OpenCode asks for with `include_usage`. Ollama's `/api/show` can supply the real window later. A server that ignores `include_usage` leaves `used` unset. Do not fill it in.

Isolation of data, not just the config file: the probe also set `HOME` and the four `XDG_*` homes, and OpenCode wrote only there. The v2 binary contains `OPENCODE_CONFIG_DIR` and `OPENCODE_DB`. Those were not the variables we ran. Prefer a Clowdy-owned directory over the person's home for whatever variable actually moves the database, and do not point `XDG_*` at it unless a check shows child tools still see the person's own `XDG`. Overriding `XDG_CONFIG_HOME` for the whole process would also move git and ssh config lookups inside tools.

Clowdy's installer stays wrong for this until it can launch `@opencode/cli` (major 2). `latestRelease` already switches on the installed major, but `managedNpm.package` is `opencode-ai`, and `existingOpenCodeState()` blocks a fresh install when `OPENCODE_CONFIG*` is set or `~/.local/share/opencode` exists. This machine has that directory. The launch path is "use the v2 binary, with Clowdy's env", not "install OpenCode 1 beside the person's v2 state".

## Pi, the fallback

Pi reads `models.json` from `PI_CODING_AGENT_DIR` (default `~/.pi/agent`, documented in `docs/environment-variables.md`). `pi-acp` inherits the variable; it does not pass `--agent-dir`. Clowdy's `isolation` field is the existing shape for this: `env` `PI_CODING_AGENT_DIR`, a directory under the daemon's data, and the platforms where that was checked. The person's `~/.pi` is then never created. It was absent before and after the probe.

```json
{
  "$schema": "https://pi.dev/schemas/models.schema.json",
  "providers": {
    "local": {
      "baseUrl": "<base>",
      "api": "openai-completions",
      "apiKey": "local",
      "models": [{
        "id": "<id>",
        "name": "<id>",
        "reasoning": false,
        "input": ["text"],
        "contextWindow": 8192,
        "maxTokens": 4096,
        "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 }
      }]
    }
  }
}
```

Pi's Ollama example omits `cost` and most other fields. The probe included zeros and `contextWindow`, and `--list-models` printed the row. `reasoning: true` plus a `thinkingLevelMap` is what filled `thought_level`. Clowdy should set `reasoning` only when it knows the model has it; otherwise the slider's only value is `off`.

`pi-models.ts` already parses the `thinking` column and throws it away. Putting those levels on `AgentModel.efforts` is what makes the desktop slider appear. The ACP option is already there, and `applyChoices` will set `thought_level` when the chat has an effort.

There is no permission block to write. Pi will not ask. The preset copy should keep saying that, and the default stays the one preset it has.

`PI_OFFLINE=1` stopped the startup fetch of `pi.dev` during the probe. Worth setting on the isolated run so a local chat does not depend on that host.

## What the picker shows

One list, grouped by the server that answered: Ollama, LM Studio, llama.cpp, or the typed URL. Choosing a row selects the agent (OpenCode 2 unless that launch is unavailable, then Pi) and the model id. The person does not pick the agent first. If both agents are installed, the choice is Clowdy's, not a second menu, until the OpenCode compaction trial fails and someone switches the fallback on.
