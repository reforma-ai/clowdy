# Antigravity

Version this pass: `agy` 1.5.22 (`--version`, `--help`, `agy acp --help`). ACP `initialize` with `HOME` under `/tmp`. No `session/new`: a no-prompt session persists a conversation when the CLI is signed in (`.briefback/provider-trial/antigravity.md`). No model call.

`initialize` matches the trial and `probe/agy-new.json`: protocol 1, agent "Antigravity ACP Server" 1.5.22, `sessionCapabilities` resume, close, load, list, additionalDirectories. No standard `systemPrompt`. `_meta.antigravity.systemPrompt.append` is true.

## Standing instructions

The trial already sent a string in `_meta.antigravity.systemPrompt.append` on `session/new`, `session/resume`, and `session/load`. The model followed it. A new process that resumed without the field answered that none was provided. The ACP `systemPrompt` field was ignored.

Send it on every session request. Clowdy already does (`systemPromptMeta` in `apps/daemon/src/providers/antigravity.ts`, merged in `v1.ts`). It does not write the person's files. It appends. It does not survive a process that forgets to send it.

CLI `agy --help` has `--print` / `-p`, `--output-format text|json|stream-json`, `--json-schema`, `--settings` (JSON for this session only, never saved), `--disable-slash-commands`, `--model`, `--effort`, `--mode`. No `--system-prompt`. A string scan of the binary found a protobuf `systemPromptOverride` on the API, not a CLI flag.

`--settings` is per process and is not saved. Whether any settings key is a system prompt was not determined from `--help`. Unchecked.

Pick the `_meta` append. There is no better channel.

## One-shot

```
agy --print --output-format json --json-schema '<schema>' --model <model> --effort <level>
```

No flag replaces the system prompt, so the prompt text has to carry the instructions. Whether `--print` writes a conversation under the person's Antigravity data was not checked, on purpose: the trial showed `session/new` with no prompt already leaves a conversation. Not a local model. Not a recipe.

## Titles

The trial, written up in `apps/daemon/src/providers/antigravity.ts`, is the record. `session_info_update` arrives after the first message. A bare prompt was titled "Run Date Command In Shell". The same `date` prompt with Clowdy's text in the append field was "Clowdy Orchestrate Shell Date". With that text only in front of the message, titles were "Clowdy Desktop App Orchestrator Setup". The title follows the instruction text the agent actually used. It is not a cut of the user message. The trial did not separate a second model call from the main turn, so the cost is unchecked.

`sessionCapabilities.title` is absent, so `naming` stays false (`v1.ts`) and Clowdy does not send `session/set_title`. The chat-title setting is declared and defaults off. The provider comment says a chat then keeps the first words of its first message until the person turns the setting on. The agent still emits its own title.
