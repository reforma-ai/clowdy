# OpenCode

## Summary

`providers/opencode.ts` launches `opencode acp` and shows `opencode auth login`. It declares nothing else. Official ACP docs, fetched 2026-12-02, describe protocol 1 with category `model`, `thought_level`, and `mode`, plus `/compact`, images, and `session/fork`. The mode option is a persona, not a permission. The binary was not installed, so none of this was seen on a handshake.

## Current module

```ts
launch: { kind: 'binary', args: ['acp'] }
login: 'opencode auth login'
```

No `models`, `read`, `login.args`, `permissions`, `compact`, `fork`, or settings. Generic permissions, default `full`. Protocol v1.

## Interfaces the docs name

Source: https://opencode.ai/docs/cli/acp/ on 2026-12-02.

| Surface | Exact shape | Clowdy today |
| --- | --- | --- |
| Protocol | version 1 | Matches v1 |
| `initialize` capabilities | `loadSession`, MCP http, `promptCapabilities.image` and `embeddedContext`, session `additionalDirectories`, `close`, `delete`, `fork`, `list`, `resume` | Image, extra folders, and resume are applied. Fork is not called. `embeddedContext` is not a special case |
| Auth | method id `opencode-login`. With `clientCapabilities.auth.terminal`, type `terminal` and args `["--login"]` (`opencode acp --login`). With `_meta["terminal-auth"]`, command `opencode` `auth` `login` | Clowdy sets neither client capability. The card text matches the command. Nothing runs it |
| Config `model` | category `model`, values `provider/model`, optional `/variant` suffix | `applyChoices` can set it once a chat stores that id. The picker cannot list it |
| Config `effort` | category `thought_level`, only when the model has variants | Same: applied only if the run already has an effort string |
| Config `mode` | category `mode`, visible primary agents. `session/set_mode` also sets the agent | Not a permission. Do not put agent names in `modePermissions` |
| Permissions | options `once` / `always` / `reject` (`allow_once`, `allow_always`, `reject_once`) | Generic ask/full already answers `session/request_permission` |
| Commands | `available_commands_update` includes `compact`. A prompt `/compact` runs compaction | `compact: '/compact'` would enable the button. Not probed |
| Questions | `elicitation/create` form with the question's own schema, only if the client advertised `elicitation.form` | Do not set `elicitation`. The handler requires `clowdy_answer` |
| Children | `_meta["opencode/child-session"]` with `id`, `parentID`, `depth`, `title`. Tool ids prefixed `childSessionId:callId` | Shown as ordinary tool updates. Not v2 child runs |
| Title | `session_info_update.title` when OpenCode renames | Dropped until `chatTitle` exists |
| Usage | prompt `usage` and `usage_update` (`used`, `size`, `cost.amount` USD) | v1 mapper already records those |
| Fork | `session/fork` does not replay. No message id in the doc | Not Clowdy's cut. v1 refuses anyway |

`cwd` must be absolute. A relative cwd is an invalid-params error.

## Unsupported or the wrong fix

- Permission presets mapped onto primary agents.
- `fork: true` on this v1 spec.
- `elicitation: true`.
- Assuming `session.compaction` must be advertised before `/compact` works. The doc says clients that do not advertise it get a `session_info_update` marker under `_meta["opencode/compaction"]` instead. The slash command is separate.

## Sources

- https://opencode.ai/docs/cli/acp/ fetched 2026-12-02
- `apps/daemon/src/providers/opencode.ts`

## Open questions

- The installed build's real option values and whether `/compact` compacts without a model error.
- Whether `opencode auth login` prints a URL or code `parseSignInOutput` already understands.
- Whether child meta should become sub-agent rows. That is mapper work, not a spec flag.

## Assumptions and limits

- No `opencode` binary on the login `PATH`. `~/.config/opencode` exists and was not opened.
