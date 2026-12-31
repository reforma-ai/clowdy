# Interactive app demo for the website

Feature task: CLO-1234

## Goal

A page on the website where a visitor sees the whole app at a glance and can click through it: Spaces, chats of
different providers in different states, sub-agents, worktrees, devices, usage and the side panel.

## Research

- The renderer already runs in a plain browser without a daemon: `?fixtures` puts `FixtureTransport` behind the
  stores (`packages/app/src/daemon/fixtures.ts`). It answers every read and most commands from memory.
- `RootStore` takes `createEnrolledTransport`, so each extra device can be another fixture transport
  (`EnrolledSpace.test.tsx` does it). The backend bridge (`BackendsBridge`) names the devices, organizations and Spaces.
- The fixture's git answers are one hard-coded repository. They are public methods, so a subclass can answer per worktree.
- The app owns global styles, focus and keyboard shortcuts, so it can only be embedded in an iframe.
- Production builds drop the fixtures (`import.meta.env.DEV`), so the demo needs an entry and a build of its own.

## Decisions

| Decision | Reason |
| --- | --- |
| Run the real renderer on scripted data, not DOM snapshots | Snapshots lose menus, hover, popovers, dark theme and GenUI, and go stale with every UI change |
| New `apps/demo`, no change to product behaviour | The product bundle must not carry demo data |
| The fixture daemon takes its reply and its shell from a script | The demo needs words of its own there, and the rest of the fixture works as it is |
| The page is a static folder with relative URLs, embedded through an iframe component | It can be hosted anywhere and cannot clash with the site's CSS |
| Storage lives in memory | The demo starts the same each time and never touches settings of an app on the same origin |
| Nothing leaves the page | No daemon, no requests. Links to made-up repositories do not open |
| Invented company, people and code | No private data on a public page |

## State map

### Header

| What | State |
| --- | --- |
| Spaces | Personal, Orbit and Storefront (organization Northwind), Tidepool (organization Open source) |
| Activity pill | Agents at work and questions waiting |
| Usage | Claude, Codex, Antigravity, Grok, Cursor at different levels, one near its limit. The server has its own accounts |

### Orbit, the Space that opens first

| Place | Chat | Provider | Shows |
| --- | --- | --- | --- |
| This Mac, `orbit` | Launch the new dashboard | Claude | Running live, work progress, sub-agents, threads on Codex and Cursor, tasks |
| This Mac, `orbit` | Pick a pricing page | Claude | `ask_user` with HTML previews |
| This Mac, `orbit` | Revenue report | Codex | GenUI: chart, filter, table, calculator |
| This Mac, `orbit` | Plan the CSV import | Antigravity | `ask_user` without previews, several questions, multi-select |
| Worktree `saved-views` | Saved views | Codex | Uncommitted changes, commits ahead, diff |
| Worktree `sso` | Sign in with SSO | Claude | Open PR, CI running |
| Worktree `timezone-fix` | Fix the timezone drift | Cursor | Merged PR, deploy after the merge |
| Build server (Ubuntu), `orbit` | Upgrade Postgres | Claude | Approval of a command |
| Build server | Nightly load test | Codex | Waits for a background command |
| Build server, worktree `query-cache` | Cache slow queries | Grok | Failed CI with the log lines |
| Mac mini | iOS build | OpenCode | Finished, unread |
| Studio PC | none | | Offline device in the composer |

### Other Spaces

| Space | Chats |
| --- | --- |
| Storefront (GitLab) | Checkout redesign (HTML mockup), product illustrations (generated images), cart bug (browser screenshots), failed import |
| Tidepool | Release 2.0 (release pipeline), issue triage (table and diagram), side project ideas |
| Personal | Weekend in Lisbon (timeline), home lab notes |

### What reacts

Switching Spaces and chats, opening threads and sub-agents, answering questions and approvals, sending a message
(scripted reply), every menu and popover, the side panel (Changes, Files, Docs, Tasks, Terminal), the task board, Settings
and the theme.

## Stages

- [x] 1. CLO-1235, demo runtime: `apps/demo`, devices, backend and git answers
- [x] 2. CLO-1236, scenario: Spaces, chats and streams of the state map
- [x] 3. CLO-1237, embed component, static build, checks in the rendered page

## Verification

A script opens the production build in Chromium, visits every chat, and fails on a console error, a request that leaves the
page or an empty stream. Screenshots of each state are looked at in light and dark, and at several widths.
