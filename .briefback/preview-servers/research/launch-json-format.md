# launch.json format (CLO-547, question 1)

Snapshot 2026-12-05. Research only. Primary source read through a page fetcher that summarizes, so quoted field wording is the fetcher's rendering of the docs, not a byte copy.

## Summary

Claude Code Desktop documents `.claude/launch.json` (JSON with comments) under "Preview servers". The schema is larger than the third-party sources say: besides `name`, `runtimeExecutable`, `runtimeArgs`, `port` and top-level `autoVerify`, the primary doc lists `cwd`, `env`, `autoPort`, `program`, `args`, `url`, and one variable, `${workspaceFolder}`. Only the first four are in the community schema. Codex's local-environment "actions" are a different, app-managed format and are not file-compatible.

## How it works (as documented)

File: `.claude/launch.json` at the root of the folder the session was started in; Claude writes it after detecting the project, the user can edit it. Preview uses that folder as the working directory. Servers are started or stopped from the "Dev servers" menu in the Browser pane header.

Top level: `version` (always `"0.0.1"` in examples), `configurations[]` (several allowed, e.g. frontend and API), `autoVerify` (optional boolean, default on; Claude screenshots and checks changes after edits).

Configuration fields (primary doc, code.claude.com/docs/en/desktop):

| Field | Type | Meaning |
| --- | --- | --- |
| `name` | string | unique identifier |
| `runtimeExecutable` | string | command (`npm`, `yarn`, `node`) |
| `runtimeArgs` | string[] | arguments, e.g. `["run","dev"]` |
| `port` | number | port the server listens on, default 3000 |
| `cwd` | string | relative to project root; `${workspaceFolder}` names the root |
| `env` | object | extra variables; doc says no secrets, the file is committed |
| `autoPort` | boolean | `true` find a free port, `false` fail if busy, unset: next free port with an exception (npm/yarn/pnpm/bun script with a hard-coded port stays stopped) |
| `program` | string | script run with `node` (alternative to `runtimeExecutable`) |
| `args` | string[] | arguments for `program` only |
| `url` | string | address opened instead of `http://localhost:<port>`; a localhost url must be origin only (no path or query) and its port must match `port`; non-local addresses go through the site approval; `http`/`https` only, no credentials. With `url` and no command, it previews a server the user runs themself |

Port behavior: the server should read `PORT`; when Claude moves a server to another port it also rewrites `--port` or `-p` in `runtimeArgs`. SSH sessions: the Dev servers menu and configured preview servers are not available at all.

Worked examples in the doc: Next.js with yarn, a two-entry monorepo (`cwd: apps/web` plus `cwd: server`, `autoPort` true and false, `env`), a `program: server.js` entry.

## Relevant files and modules

Nothing in this repo reads or mentions `launch.json` today (grep over apps, packages, scripts, `.claude`: no hits).

## Sources

- [Claude Code Desktop docs, "Preview servers / launch.json"](https://code.claude.com/docs/en/desktop), read 2026-12-05; the page shows no last-updated date; only the first 100,000 of 276,217 characters were read, and the whole launch.json section lay inside them. Confirmed by this source: every field in the table, `version` `"0.0.1"`, `autoVerify`, comments allowed, `${workspaceFolder}` in `cwd`.
- [spec-first 1.13.2 `launch-json-schema.md`](https://cdn.jsdelivr.net/npm/spec-first@1.13.2/skills/spec-polish-beta/references/launch-json-schema.md), read 2026-12-05, community. Says `version` `"0.2.0"` (differs from the doc's `"0.0.1"`), reads `name`, `runtimeExecutable` (required), `runtimeArgs`, `port` (required), `cwd`, `env`; ignores VS Code fields (`type`, `request`, `console`, `stopOnEntry`). Lists stub defaults: Rails `bin/dev` 3000, Vite 5173, Astro 4321, SvelteKit 5173, Next/Nuxt/Remix 3000.
- Claude Code issue tracker, reached only through search-result summaries (the mirror claudeissues.com did not resolve from this machine, GitHub issue numbers not confirmed): community reports 2026-03 to 2026-09 of preview_start failing to find `launch.json` in a nested worktree (`.claude/worktrees/<name>/`), resolving the file from the session cwd instead of the calling agent, relative `cwd` resolved against the session worktree, spawn failing with "No such file or directory" (suggested fix: inherit the login PATH), failures under macOS `~/Documents`, and https previews. These are bug reports, not schema.
- [Codex local environments](https://developers.openai.com/codex/app/local-environments) (redirects to learn.chatgpt.com/docs/environments/local-environment), read 2026-12-05: config lives in a `.codex` folder at the project root, edited through the app settings; the page documents setup scripts (run when a worktree is created) and "actions" (named commands such as `npm start`, with an icon, optional per-platform variants, run in the integrated terminal). It does not document a file name or field names.

## Constraints

- Confirmed fields cover everything Clowdy needs to launch: executable plus args, or `program` plus `args`, `cwd`, `env`, `port`, `url`.
- The doc's relative `cwd` is "relative to project root"; community reports show Claude itself mixes the main repo and the worktree. For Clowdy the root must be the chat's place (worktree or folder), decided deliberately.
- `url` rules (localhost origin only, port equals `port`) are a security rule worth copying; non-local urls need an approval step.
- No documented variables other than `${workspaceFolder}`; no documented `${port}` substitution; the `PORT` env var is the contract.
- Codex actions are app-local settings, not a repo file: no compatibility target.

## Open questions

- Whether Claude Desktop accepts `runtimeExecutable` as an absolute path or shell string (the doc does not say; one command string vs executable plus args decides whether Clowdy needs a shell).
- Behavior of duplicate `name`, a missing `port` with `url` only, and unknown fields (not documented).
- Whether `autoPort` rewriting of `--port`/`-p` should be copied.
- Meaning of `version` beyond `"0.0.1"` (the community source says `"0.2.0"`).

## Assumptions and limits

- The fetcher summarizes pages, so field wording is paraphrase; verify against the live page before writing a schema.
- Nothing was run against Claude Desktop; no behavior is observed, only documented or reported.
- Remaining 176k characters of the Desktop page were not read (they were outside the launch.json section as far as the fetcher reported).
