# omp

## Summary

`providers/omp.ts` launches `omp acp` and shows `omp login`. omp.sh, fetched 2026-12-02, says to sign in by running `omp` and typing `/login`. The agent source that was fetched exposes three config options Clowdy already knows how to set: `mode`, `model`, and `thinking`. Mode is Default or Plan, not the four permission presets. No binary was installed.

## Current module

```ts
launch: { kind: 'binary', args: ['acp'] }
login: 'omp login'
```

Generic permissions. Protocol v1.

## Interfaces

Two sources, which can disagree. The product doc is https://omp.sh/docs/acp. The method table is `packages/coding-agent/src/modes/acp/acp-agent.ts` at `can1357/oh-my-pi` commit `403931b9`.

| Surface | Exact shape in that commit | Clowdy today |
| --- | --- | --- |
| Protocol | `protocolVersion: 1`, agent info name `oh-my-pi` | v1 |
| Capabilities | `loadSession`, MCP http and sse, `embeddedContext`, `image`, session `list`, `fork`, `resume`, `close` | Image and resume apply. Fork does not |
| Auth | id `agent` ("Use existing local credentials"). If `clientCapabilities.auth.terminal`, also id `terminal`, type `terminal`, args from `ACP_TERMINAL_AUTH_FLAG` (a desktop note says `--acp-terminal-auth`) | Clowdy does not set `auth.terminal`. `authenticate` returns `{}` after checking the method id |
| Config `mode` | id `mode`, category `mode`, values `default` and, when `plan.enabled`, `plan` | `applyChoices` can set `plan` or `default`. That is not ask/full. Leave plan out of presets, as Claude does |
| Config `model` | id `model`, category `model`, value `provider/id` | Picker empty. Apply works for a stored id |
| Config `thinking` | id `thinking`, category `thought_level`, values `off`, `auto`, then the model's levels | Applied only when the run's effort string matches. Catalog has no efforts until `models()` records them |
| Permissions | Ask before shell, delete, and move. Options once, always, reject, always reject. `omp acp --approval-mode yolo` skips prompts. Ordinary edits do not ask | Generic ask/full covers the requests that are sent. Yolo is a launch flag |
| Compact | Product doc: the command menu includes `/compact`. `/plan` is TUI-only | `compact: '/compact'` matches the product doc. The commit's slash-command list was not fully read |
| Fork | Method on the class is `unstable_forkSession`. A desktop note of that tree calls the wire method `unstable/forkSession` | Clowdy v2 calls `session/fork`. v1 calls nothing. Do not set the flag |
| Login text | Product doc: TUI `/login`, not a subcommand | `omp login` may be the wrong hint |

A GitHub issue on that repo, dated 2026-11-13, says omp `18.20.0` returned exactly `mode`, `model`, and `thinking` from `session/new`. That is someone else's probe, not this machine.

`cwd` must be absolute.

## Unsupported

- Mapping Plan to Clowdy `ask`.
- `fork: true`.
- Assuming `omp login` starts sign-in.

## Sources

- https://omp.sh/docs/acp fetched 2026-12-02
- `can1357/oh-my-pi` `packages/coding-agent/src/modes/acp/acp-agent.ts` commit `403931b9`
- https://github.com/can1357/oh-my-pi/issues/19153 (omp 18.20.0, 2026-11-13, third party)
- `apps/daemon/src/providers/omp.ts`

## Open questions

- Whether the release omp.sh documents still uses `unstable_forkSession`.
- The real login subcommand, from `omp --help` once it is installed.
- Whether `/compact` is in `available_commands_update` or only described in the editor article.

## Assumptions and limits

- No `omp` binary and no `~/.omp`. The commit is not a version pin.
