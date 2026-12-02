# Hermes

## Summary

`providers/hermes.ts` launches `hermes acp` and shows `hermes login`. Current `main` of `NousResearch/hermes-agent` advertises model, reasoning, and edit policy as `configOptions`, and the compact command is `/compress`, not `/compact`. Edit-policy values are not the session mode ids. No binary was installed. The ACP doc's sign-in commands are `hermes model` and `hermes acp --setup`.

## Current module

```ts
launch: { kind: 'binary', args: ['acp'] }
login: 'hermes login'
```

Generic permissions. Protocol v1.

## Interfaces

Fetched from `main` on 2026-12-02: `acp_adapter/modes.py`, `acp_adapter/gateway_session_meta.py`, `acp_adapter/gateway_server.py`.

| Surface | Exact shape | Clowdy today |
| --- | --- | --- |
| Edit policy option | id `edit_approval_policy`, category `mode`, name `Edits`. Values `ask` (Default), `workspace_session` (Accept Edits), `session` (Don't Ask) | `applyChoices` can set these strings. It will not set `default` or `accept_edits` |
| Session modes | ids `default`, `accept_edits`, `dont_ask`, changed with `session/set_mode` | Ignored, because the config option is what Clowdy writes. Use the policy values above |
| Model | id `model`, category `model`, ids `provider:model` | Picker empty. Apply works for a stored id |
| Reasoning | id `reasoning_effort`, category `thought_level`. Choices `default`, `none`, then `VALID_REASONING_EFFORTS`. `default` sends effort null | Applied when the effort string matches a choice. The constant's strings were not opened |
| Service tier | id `service_tier`, category `other`, labels Normal, Fast, Auto, Cold, Ultrafast, only when the model supports fast mode | Category `other` is ignored |
| Compact | Command name `compress`, description "Compress conversation context". Unknown slash commands go to the model | `compact: '/compress'`. `/compact` would be a model turn |
| Other commands | `help`, `model`, `tools`, `context`, `reset`, `steer`, `queue`, `usage`, `status`, `version`, `title`, `undo`, `retry` | Not used. `/usage` is prose |
| Fork | `gateway_server.py` sets `SessionCapabilities(fork=..., list=...)` and implements `fork_session` | v1 will not call it. A PR note on the same repo says initialize returns protocol version 1 |
| Title | `title_update` sends `session_info_update` with `title`. `/title` sets one | Auto-title on the first message was not traced. A `chatTitle` switch would accept a title if one is sent |
| Approvals | `allow_once`, `allow_session`, `allow_always`, `deny` | Generic ask/full only sees allow versus reject. `allow_session` and `allow_always` are not separate Clowdy answers |
| Login | Docs: `hermes model`, or `hermes acp --setup` as terminal auth | `hermes login` is not that command |
| Sub-agents | Toolset includes `delegate_task` | A tool call, not an ACP child session |

Suggested preset mapping, after a probe of the installed build: Clowdy `ask` → value `ask`, `accept-edits` → `workspace_session`, both with `answer: 'ask'`. Leave `full` as generic allow. `session` still asks on sensitive paths.

## Unsupported

- Using mode ids `accept_edits` or `dont_ask` as `PermissionPlan.mode`.
- `compact: '/compact'`.
- `fork: true` without a v1 message-scoped fork.
- Service tier as effort. It is category `other`.

## Sources

- https://hermes-agent.nousresearch.com/docs/user-guide/features/acp fetched 2026-12-02
- `NousResearch/hermes-agent` `main`: `acp_adapter/modes.py`, `gateway_session_meta.py`, `gateway_server.py`
- `apps/daemon/src/providers/hermes.ts`

## Open questions

- The strings inside `VALID_REASONING_EFFORTS`.
- Whether a released Hermes, as opposed to `main`, already sends these options. The repo history shows the pickers landing across 2026.
- Whether the first turn emits a title by itself.

## Assumptions and limits

- No `hermes` or `hermes-acp` binary, and no `~/.hermes`. Gateway code and the in-process server are described as sharing `modes.py`. Only the gateway files were read in full.
