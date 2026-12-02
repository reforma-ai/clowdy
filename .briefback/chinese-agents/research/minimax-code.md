# MiniMax Code

## Summary

The registry package is a launcher, not the agent. It answers `initialize` itself, downloads `@minimax-ai/code`, and forwards later requests. On Node 22.16.0 the download's install check fails. On Node 26.5.0 the real CLI starts and `session/new` asks for `mcode login`. The launcher's `initialize` is what the client keeps. Auth methods are omitted unless the client advertises terminal auth. Clowdy does not.

## Measured

Installed `@minimax-ai/code-acp@0.8.1` under `/tmp/clowdy-cn-agents/minimax`. Command: `code-acp acp`. Cache dir `MCODE_ACP_CACHE_DIR` under the temp home. No `mcode` on `PATH` before the probe.

Node v22.16.0. `initialize` returned protocol 1, `agentInfo` `minimax-code` `0.8.1`, `loadSession`, session `list` / `fork` / `resume` / `close`, image prompts, and no `authMethods`. `session/new` then failed `-32603`: `npm install @minimax-ai/code@0.8.1` exited 1. The package log said Node 22.16.0 is outside "Node 22.19+, 24, 25, or 26" and pointed at `verify-native-install.mjs`.

Node v26.5.0, fresh home. The same `initialize` shape came back, still with no auth methods. `session/new` returned `-32000` "Authentication required: Run `mcode login` and try again." No model list and no prompt.

The missing auth methods match the launcher source: `authMethods` is included only when `clientCapabilities.auth.terminal` or `_meta['terminal-auth']` is true (`acp.js`). This probe set neither. The source also sends the child its own `initialize` under a private id and does not forward that response (`BOOTSTRAP_INIT_ID`).

`@minimax-ai/code-acp` `package.json` `engines` is `>=22.19 <23 || >=24 <27`. Clowdy's Pi provider already records `minNode` `22.19.0` for the same class of floor (`apps/daemon/src/providers/pi.ts`).

## Docs, not run

`https://code.minimax.io/docs/cli/integrations`: `mcode acp`, and login `mcode acp login --region`. `https://platform.minimax.io/docs/m-plan/minimax-code`: `mcode login --region global`, then `/status` in the TUI for the account and the 5-hour and weekly quota. `https://code.minimax.io/docs/cli/features` says `/status` shows those percentages for a signed-in account.

`@minimax-ai/code` itself had 29,542 downloads in that same week. The registry number, 2,766, is only the launcher. The curl installer on the MiniMax page was not run, so installs that never touch npm are not in either count.

## Constraints

Two different failures, depending on Node. A Clowdy machine on 22.16 never reaches login. A machine on 22.19+ still gets a placeholder `initialize` and a `session/new` that wants `mcode login`.

## Open questions

- The child's real `initialize`, which the launcher drops.
- `session/new` after `mcode login`, and whether `/status` has a non-interactive form. Not found in the help that was run, because `mcode` was only the child of the launcher.
