# Ranked gaps

## Summary

Ship only the rows whose interface matches a door Clowdy already calls, and only after the binary on that machine returns the same values. The six binaries were absent here, so those rows are source or docs, not a probe. Cursor's mode ids are probed and still should not be wired as the four permission presets.

## Do these after a local handshake

1. **Model catalog from category `model`.** OpenCode, omp, and Hermes document a `session/new` select whose category is `model`. A `Provider.models` that opens ACP, reads that option, and sends no prompt would fill the picker. `applyChoices` can already set the value later. Hermes also has `reasoning_effort` in category `thought_level`; put those choice values on `AgentModel.efforts` or the effort menu stays empty. Delete or close the probe session. OpenCode keeps saved sessions (`session/close` detaches and keeps them). Hermes docs say a new session with no prompt stays in memory only.

2. **Hermes edit policy, not Hermes mode ids.** Config option id `edit_approval_policy`, category `mode`, values `ask`, `workspace_session`, `session` (labels Default, Accept Edits, Don't Ask). Session mode ids are the other namespace: `default`, `accept_edits`, `dont_ask`. `applyChoices` matches the select values, so a preset must send `ask` or `workspace_session`. Map Clowdy `ask` to `ask` and `accept-edits` to `workspace_session`, with `answer: 'ask'`. Do not map `full` to `session`: that policy still asks on sensitive paths and is not "any command". Leave `full` on the generic allow. Source: `acp_adapter/modes.py` and `gateway_session_meta.py` on `NousResearch/hermes-agent` `main`, fetched 2026-12-02.

3. **Compact where the slash command is documented.** Set `compact` to the string the agent actually runs. OpenCode and Copilot and omp: `/compact`. Hermes: `/compress` (`COMMANDS` in `gateway_session_meta.py`). Hermes help text says an unknown slash command is sent to the model, so `/compact` on Hermes would spend a turn. Gemini and Grok do not document `/compact` in the pages read here. Cursor's handshake did not include a command list. Do not guess.

4. **OpenCode chat titles.** Docs say a rename sends `session_info_update` with `title`. v1 already forwards that to `offerTitle`. `sessionTitle` drops it unless the spec has `chatTitle`. Add `chatTitleSetting('OpenCode')` with no launch effect, the same kind of switch Claude uses. Confirm on a real session that a title arrives before treating the default as on.

5. **Sign-in text that matches the vendor command.** Copilot's reference documents `copilot login` (browser or device code). The spec has no `login` string. Grok's agent-mode page says `grok login` or `XAI_API_KEY`. The spec has no `login` string. Display strings do not start a login. `Provider.login` still needs an output shape `parseSignInOutput` understands, which was not run. OpenCode's string `opencode auth login` matches the ACP doc. omp's string `omp login` does not match omp.sh, which says to open the TUI and type `/login`. Hermes's string `hermes login` does not match the ACP doc, which says `hermes model` or `hermes acp --setup`.

## Needs an engine change, not a spec flag

6. **`session/set_mode` when there is no category-`mode` option.** Gemini's ACP doc and `setSessionMode` take mode ids `default`, `autoEdit`, `yolo`, and `plan` (`ApprovalMode` in `packages/core/src/policy/types.ts` on `main`). `newSession` in the fetched handler returns `modes` and `models`, not `configOptions`. Grok's agent-mode page lists `session/set_mode` and permission ids `default`, `acceptEdits`, `auto`, `dontAsk`, `bypassPermissions`, `plan`. Clowdy will not send those. A preset that only sets `PermissionPlan.mode` does nothing for them.

7. **Model apply for Gemini and Grok.** Gemini: `unstable_setSessionModel` with `modelId`, and `models.availableModels` / `currentModelId` on the session result. Grok: `session/set_model`, and `modelState` on initialize `_meta`. Reading the list in `Provider.models` is possible from a private handshake. The chat still cannot select one until the session layer calls the vendor method. Category `model` is not documented for either.

8. **v1 `session/fork` that cuts at a message.** OpenCode documents `session/fork` on protocol 1, without a message id. omp's fetched agent implements `unstable_forkSession`. Hermes advertises `sessionCapabilities.fork` and implements `fork_session` on the Python adapter. Cursor's probe advertised `sessionCapabilities.list` only. Setting `AgentSpec.fork` on any of them turns the button on and the v1 layer then rejects the call.

9. **`authenticate` before `session/new`.** Grok's official stdio example calls `authenticate` with `cached_token` or `xai.api_key` before creating a session. Clowdy never does. If a Grok build requires that call, chats fail until the engine sends it. Not probed.

## Do not do

- OpenCode category `mode` is the primary agent (build, plan, and the rest), not a permission preset.
- omp category `mode` is `default` or `plan`. Plan is a working mode. Claude's module already leaves plan out of permissions.
- Cursor modes `agent`, `plan`, `ask` are real config values (probe below) and are not the four presets. `ask` colliding with Clowdy's preset id is a trap.
- `elicitation: true` on OpenCode. Its forms use the question's own schema. Clowdy answers `{ clowdy_answer }` and rejects any other shape.
- Copilot `--model`, `--mode`, and `--effort` are process launch flags. `session/new` does not carry them. `defaultMode` in settings is ignored for `--acp`. There is no documented category-`model` option.
- `promptCacheTtlMs` for anyone but Claude and Codex. No vendor page in this pass gave a number.
- `protocol: 'v2'` from a docs mention of child sessions. OpenCode children ride on the parent update as `_meta["opencode/child-session"]`. That is not ACP v2 `state_update`.

## Proof that was not a probe

| Agent | Best evidence this pass | Missing |
| --- | --- | --- |
| OpenCode | https://opencode.ai/docs/cli/acp/ fetched 2026-12-02 | Binary, so no live `configOptions` |
| Gemini | `docs/cli/acp-mode.md` and `acpSession.ts` on `google-gemini/gemini-cli` `main`; `ApprovalMode` in `packages/core/src/policy/types.ts`; handler snapshot `acpClient.ts` blob `07ab16db` | Binary. Blob is not proven equal to today's `main` |
| Copilot | https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server and the CLI command reference, fetched 2026-12-02 | Binary. `set_config_option` neither confirmed nor denied |
| Grok | https://docs.grok.com/build/cli/headless-scripting and the agent-mode page mirrored from `xai-org/grok-build` `crates/codegen/xai-grok-pager/docs/user-guide/15-agent-mode.md` | Binary |
| omp | https://omp.sh/docs/acp fetched 2026-12-02; `packages/coding-agent/src/modes/acp/acp-agent.ts` at `can1357/oh-my-pi` commit `403931b9` | Binary. Commit is not proven to be the omp release omp.sh describes |
| Hermes | `acp_adapter/modes.py`, `gateway_session_meta.py`, `gateway_server.py` on `NousResearch/hermes-agent` `main` | Binary. `main` may be ahead of a release |

Cursor is the exception: [installed-three.md](installed-three.md).
