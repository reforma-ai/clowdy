# Provider Git attribution

CLO-1270

Clowdy chats request that providers omit their signatures in commit messages and pull request descriptions by default. Each provider has an opt-in in its settings. Clowdy's own attribution preference still applies independently.

- [x] CLO-1271. Expose the preference through the existing provider settings. Apply it to new, resumed, and retried turns. Verify opt-in and the Clowdy attribution instruction.
- [x] CLO-1272. Audit every built-in provider. Pass native overrides through supported session controls and verify the default and opt-in. Use the turn instruction for providers without a safe session override.

## Provider audit

| Provider | Attribution behavior |
| --- | --- |
| Claude Code | The ACP adapter forwards session settings to Claude Code. Empty commit and PR attribution values disable its native text. Opt-in lets Claude Code use its own configuration. |
| GitHub Copilot | An isolated ACP 1.0.129 request confirmed that the default commit trailer disappears with `includeCoAuthoredBy: false` in the CLI settings file. ACP did not accept that setting or its SDK counterpart. Its native prompt honors an explicit opt-out. |
| Codex | 0.172 lists `codex_git_commit` as removed. Current upstream attribution can be controlled by the Codex account. Clowdy passes the user's preference in the conversation. |
| Grok | The 2.0.31 local agent host used by ACP disables both signatures. |
| OpenCode | Older releases included attribution instructions. The v1.18.29 shell prompt no longer includes them. |
| Pi, Oh My Pi, Kimi Code, Hermes, Antigravity | No built-in commit or PR attribution control was found. Provider extensions and hooks can add their own text. |

[Claude SDK attribution](https://code.claude.com/docs/en/agent-sdk/modifying-system-prompts#turn-off-the-context-your-agent-replaces), [Copilot CLI settings](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-config-dir-reference), [Codex attribution policy](https://github.com/openai/codex/blob/main/codex-rs/ext/git-attribution/src/policy.rs), [Grok ACP](https://docs.grok.com/build/cli/headless-scripting), [OpenCode configuration](https://opencode.ai/config.json)
