# GitHub Copilot CLI

## Summary

`providers/copilot.ts` launches `copilot --acp` and declares nothing else, not even a login string. GitHub's ACP page says model, effort, and tool filters are server launch flags, not fields of `session/new`. `/compact` and `/usage` are advertised slash commands. The binary was not installed. `~/.copilot` exists and was not read.

## Current module

```ts
launch: { kind: 'binary', args: ['--acp'] }
```

No `login` string. Generic permissions. Protocol v1.

## Interfaces

Source pages fetched 2026-12-02.

| Surface | Exact shape | Clowdy today |
| --- | --- | --- |
| Launch | `copilot --acp` or `copilot --acp --stdio`. `--port` is TCP and is the wrong transport | The module matches stdio |
| Per session | `session/new` sets cwd and MCP servers. It does not carry tools or reasoning | Matches what v1 sends |
| Effort | `--effort` / `--reasoning-effort` = `low`, `medium`, `high`, `xhigh`, `max`, fixed for every session of that process | Not a `thought_level` option. `PermissionPlan` cannot change argv |
| Model | `--model`, or slash `/model`. The ACP page says a command that would open a picker returns text instead, and `/model` is in the advertised list | No structured catalog documented. Do not invent `Provider.models` from `/model` text |
| Mode | `--mode` = `interactive`, `plan`, `autopilot`. Settings `defaultMode` is ignored for `--acp` | Not the four presets. `plan` and `autopilot` are working modes |
| Compact | Slash `/compact`, advertised as `available_commands_update` name `compact` | `compact: '/compact'` matches the doc. Not probed |
| Usage text | Slash `/usage` and `/context` return without a model call, per the ACP page | No stable JSON schema. A `read()` that scrapes that text would be brittle |
| Login | `copilot login`, browser by default on a local desktop, device code in CI. Token env `COPILOT_GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN` | No card text. `/login` inside ACP is documented as a terminal command and is not in the ACP command list |
| Permissions | `session/request_permission` in the sample client. Sandbox via `--sandbox` / `--no-sandbox` and saved settings | Generic ask/full is the matching door |

Also advertised over ACP, and not a Clowdy feature: `/context`, `/session`, `/rename`, `/plan`, `/review`, `/research`, `/mcp`, `/env`. Commands that need a terminal UI, including `/login` and `/settings`, are not handled: the text is sent to the model.

## Unsupported

- Per-chat model or effort without a new way to put launch flags on one session's process.
- Treating `--mode autopilot` as Clowdy `auto` or `full`. The doc does not say it is a permission policy.
- Account usage bars. `/usage` is prose.

## Sources

- https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server
- https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference (`copilot login`, `--mode`, `--model`, `/compact`)
- https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-config-dir-reference (`defaultMode` ignored for `--acp`)
- `apps/daemon/src/providers/copilot.ts`

## Open questions

- Whether a live `session/new` also returns `configOptions` the ACP article never mentions.
- Whether `copilot login` prints a URL and a code the existing scraper accepts.

## Assumptions and limits

- No `copilot` binary on the login `PATH`. Directory presence is not a version.
