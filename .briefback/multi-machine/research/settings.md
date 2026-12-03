# Settings: the machine and the person

## Summary

A daemon stores the agent's program, environment, sign-in and the switches the person flipped, in files under its data directory. The window stores presentation and "what I last picked" in `localStorage` on this computer. The main process stores the list of servers. Nothing is synced to a second daemon, because the window only talks to one. Preferences the person expects to set once are split across those three places. Facts of a machine (where the binary is, who is signed in, the path of a folder) must stay where they are.

## What a daemon stores

`agents.json` in the data directory (`apps/daemon/src/engine/acp/registry.ts`, `parseStored`):

- `overrides[id].path`, an absolute program path on that machine
- `overrides[id].env`, variables the person typed. Values are sealed with a key beside the file (`apps/daemon/src/engine/acp/secretBox.ts`). Copying the file to another machine does not open the secrets
- `overrides[id].enabled`
- `overrides[id].permission`, one of `ask`, `accept-edits`, `auto`, `full` (`packages/protocol/src/agents.ts`, `PERMISSION_PRESETS`)
- `overrides[id].settings`, booleans. Built-in ones include `commitMessage` (`COMMIT_MESSAGE_SETTING_ID`) and `promptSuggestions`. Providers add their own (`catalog.ts`, `commitMessageSetting`)
- `agents[]`, custom agents: id, command, args, env, `taskTools`, elicitation
- `shared.subagents`, `shared.promptSuggestions`

`commitMessageAgent` picks the provider with `gitTextPriority` whose `commitMessage` setting is on (`packages/protocol/src/agents.ts`). That choice is per daemon. The comment in `appSettings.ts` about authority across devices applies to pull-request attribution, which is a different row, not to this file.

`app_settings` in `clowdy.db` (`apps/daemon/src/db/appSettings.ts`):

- `branchPrefix`
- `pullRequestAttribution` and a conflict flag
- `delegation`
- `threadLimit.maxThreadDepth`, `maxActiveThreads`, `maxThreads`

`skills.json`: skill folder names that are off (`apps/daemon/src/skills/settings.ts`). User skill files come from `CLOWDY_USER_SKILLS_DIRS` on that machine, system skills from the bundle that machine runs.

`power.json`: `sleepMode` (`apps/daemon/src/power.ts`).

Project row `settings`: `maxParallelRuns`, engine, chat mode, model, effort, icon, and the unused `targetBranch` (`packages/protocol/src/domain.ts`). Folder `settings`: name, `baseBranch`, setup files and command. These are per project row, so two daemons have two copies.

The daemon does not store the app's theme, the last model the person picked, or the window's layout. `ProjectSettings.engine` of `LAST_USED` is left for the app to resolve (`domain.ts`, `projectEngine`).

## What this computer stores

Renderer `localStorage` (modules that name a key):

| Key | Module | What |
| --- | --- | --- |
| `clowdy:theme` | `renderer/theme.ts` | theme |
| `clowdy:selected-project` | `stores/RootStore.ts` | last project id, meaningful for one daemon |
| `clowdy:branch-prefix`, `clowdy:branch-prefix-pending` | `features/chats/branchPrefix.ts` | reconciled with the daemon's `branchPrefix` |
| `clowdy:new-chat-engine`, `clowdy:new-chat-mode`, `clowdy:new-chat-worktree` | `features/chats/newChatDefaults.ts` | "this computer" when the project follows the app |
| `clowdy:model-choice` | `features/chats/modelSelection.ts` | last model and effort, "on this machine" |
| `clowdy:pull-request-attribution` | `features/changes/sourceControlPreferences.ts` | also migrated into the daemon |
| `clowdy:collapse-diffs-by-default`, `clowdy:push-after-commit-and-merge` | same | diff layout, auto-sync |
| `clowdy:notifications-*` | `features/notifications/notificationPreferences.ts` | indicator, scope, sounds |
| `clowdy:show-finished-threads`, `clowdy:expand-running-agents`, `clowdy:show-unused-worktrees` | `features/agents/chatListPreferences.ts` | list layout |
| `clowdy:show-composer-*` | `features/chats/composerBannerPreferences.ts` | composer chips |
| `clowdy:default-editor`, `clowdy:default-terminal`, `clowdy:default-file-manager` | `features/openWith/openWithPreferences.ts` | apps on this Mac |
| `clowdy:swipe-to-reply` | settings chat tests | gesture |
| new-chat drafts | `stores/NewChatDrafts.ts` | per project id |

The search was by key prefix in `apps/desktop/src/renderer`. A key written outside these modules can exist.

Main process, under Electron `userData` (`apps/desktop/AGENTS.md`):

- `remote/environments.json`, the servers and `activeId`, no tokens
- `remote/known_hosts`
- direct-connection tokens in the system keychain (`service.ts`)
- native theme source, set via `setThemeSource` (`index.ts`)

`sessionStorage` key `clowdy.reopenSettings` only restores Settings after a reload (`features/remote/reopenSettings.ts`).

Open-with apps, the system folder dialog and the system clipboard are this Mac (`useRemoteMode.ts`). On a remote window they are already disabled. They stay this Mac's even when a chat's files are on a server.

## Split

Machine facts, leave them on the daemon that measured them:

- `overrides.path`, custom-agent `command`, install location
- `overrides.env` and the seal key
- sign-in, usage, release check, maintenance (`AgentInfo` in `agents.ts`)
- folder paths, workspace paths, `CLOWDY_*` directories
- `power.json` (that computer's sleep)
- Open-with apps and notification delivery that is tied to this Mac's OS
- `maxParallelRuns` (how many runs this machine takes)
- skill files and which bundles are installed. Two machines can be on different bundle versions (`Health.version`)

The person's preferences, the ones they will expect to set once:

- enabled, permission preset, boolean switches including commit message and prompt suggestions
- `shared.subagents` and `shared.promptSuggestions`
- branch prefix, delegation, thread limits, pull-request attribution
- new-chat engine and mode, last model (`clowdy:model-choice` is already per this computer; with several machines the person still has one app)
- which skills are disabled, by folder name, when that skill exists on the machine
- project name, icon, default engine and mode for a matched project

On the line, and called out because a wrong default is annoying:

- Folder setup (copied files and the setup command). It runs on the machine that makes the worktree, and the files it copies (`.env`) are often not the same bytes. Recommend: the command and the file list are a preference the person can copy, and they are not applied automatically to a machine that already has its own.
- `baseBranch`. Often the same (`main`), sometimes not.
- `sleepMode`. A laptop and a server do not want the same policy. Leave it per machine.
- Auto-sync after commit (`clowdy:push-after-commit-and-merge`). It is a preference, and it pushes from the machine that has the worktree. One switch in the app can be sent with the git write. It does not have to live in both databases first.

## How "set once" can work without a new store

The app already is the place that holds several of these (`localStorage` for the new-chat defaults, the model, the branch prefix it reconciles). For a preference that lives only in a daemon today (`agents.json` switches, skill flags, delegation), the window can write the same command to each connected daemon when the person changes it, and read it back from the daemon they are editing. There is no need for a third database. A daemon that is offline keeps its previous values until the next successful write. The person should see that the server did not take the change.

Do not copy `agents.json` as a file. The sealed env and the absolute paths are the part that must not move. Copy the fields that are preferences, by the existing update commands (`registry.ts` already patches one agent at a time).

`clowdy:selected-project` stores a `prj_` id. With two daemons it should store the origin group, or a machine plus id. A raw id from the last daemon will select nothing, or the wrong project, after a switch. That key is why stage 2 wants the group id in the window before more writes land.

## Assumptions and limits

Not every `localStorage` write in the renderer was opened. The table is the modules whose keys turned up in search. Provider-specific setting ids beyond `commitMessage` and `promptSuggestions` were not listed one by one (`catalog.ts` builds them per provider). The command names for `agent.update` were not traced to the HTTP route. `secretBox.ts` was read only for what it claims to seal.
