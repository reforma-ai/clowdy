# Chat Outputs

> Keep this plan current during implementation.
> Check off outcomes as they are completed.
> Mark a stage complete when its outcome, review, and required stage checks pass.
> Record scope changes, review findings, and check evidence as work progresses.
> Record final integrated verification and delivery for the feature.

**Goal:** A chat lists what its work produced (files, folders and links) in an Outputs section of the Info panel.
**Approach:** The daemon keeps outputs per root chat, following chat pull request links for storage, thread propagation and events, and task references for validation. Agents add them with chat tools. The app merges them with the outputs of the chat's tasks and draws them as an Info panel block.
**Feature task:** `CLO-1049`
**Research and specs:** [Task domain map](../docs/map/tasks.md) (the task model this reuses). Findings are in **Current behavior** below.

## Current behavior

- Task outputs are `TaskReference[]` (`packages/protocol/src/domain.ts`), validated in `apps/daemon/src/domain/taskReferences.ts` and drawn by `packages/app/src/features/tasks/ReferencesSection.tsx`.
- Chat pull request links (`apps/daemon/src/domain/chatPullRequests.ts`) are stored on the root chat with the thread they came from, announced by `chat.pullRequests.changed`, and shown under Source control.
- The Info panel is a set of blocks with order, visibility and collapse preferences (`packages/app/src/features/chats/infoPanelPreferences.ts`, `SummaryContent.tsx`). New blocks join a saved order at its end.
- Chats live on the daemon that hosts them, also in a Space with a collaboration backend, so chat outputs need no backend storage.

**Decisions**

The question card timed out and selected the recommended options. They are defaults the user has not confirmed.

- Outputs hold what an agent adds to the chat plus the outputs of the chat's tasks, labeled with the task key.
- Pull requests stay in Source control. A pull request URL given as an output becomes a chat pull request link.
- An output added in a thread goes to the root chat and names the thread.
- The rules are those of task outputs: files and folders inside Space folders, and HTTP(S) URLs. No file copies.

**Assumptions**

- As on tasks, there is no Add in the UI, a person can remove what an agent added to the chat, and the section is absent when empty.
- A task's output is removed on the task, not from the chat.
- A task's pull request is left out of Outputs only when Source control is shown and lists it, so none disappears.
- A file of a backend task opens through the folder of this device with the same name. Without one, the row does not open.
- The CLI reads a relative path from its working folder, as `clowdy task attach` does.
- A file opens in the place the chat works in, as task outputs do. One that exists only in a thread's worktree reports that it is missing.

**Reuse:** `referenceFromText`, `checkReferences`, `spellReference` (`apps/daemon/src/domain/taskReferences.ts`), `rootChatOf` (`apps/daemon/src/domain/chats.ts`), `linkChatPullRequest`, `openReference` (`packages/app/src/features/tasks/taskNav.ts`), `SummaryGroup`, `ComposerBannerList`.

## Out of scope

- Detecting documents automatically, copying temporary files, adding outputs by hand.

## Stage 1 — Chat outputs in the daemon and agent tools

**Depends on:** None.
**Stage task:** `CLO-1050`
**Assignment:** Coordinating chat.

- [x] Complete
  - [x] Protocol type, event, route, access policy and delegation tool names
  - [x] Storage (migration 78, after 77 of another change), domain rules, HTTP read and removal, interactive socket allowlist
  - [x] `chat_output_add`, `chat_output_remove`, `chat_output_list` and their CLI commands
  - [x] Guidance in the orchestrate and thread skills

**Done when:** an agent in a thread adds a file with `clowdy chat output-add`, and the root chat's outputs list it with the thread's title.
**Verify:** daemon and protocol typecheck, focused daemon tests, system skill validation.
**Evidence:** commit `83fc44270`. Daemon and protocol typecheck, 615 protocol tests, storage, chat output, route drift and tool tests pass on the branch merged with `next`. The CLI commands ran against a throwaway daemon.

## Stage 2 — Outputs in the Info panel

**Depends on:** Stage 1.
**Stage task:** `CLO-1051`
**Assignment:** Coordinating chat.

- [x] Complete
  - [x] Transport methods with parity in the fixture, reload on the event, no outputs from a device that lacks the route
  - [x] Outputs block merging chat and task outputs, with opening and removal
  - [x] Visibility and order in Settings > Chat > Info panel, translations, changelog
  - [x] Screenshots at narrow and wide widths

**Done when:** the Info panel lists a chat's own and its tasks' outputs without duplicates, and each row opens.
**Verify:** app typecheck, focused tests, fixture screenshots.
**Evidence:** commit `2e2c9844b`. App typecheck passes, and 5172 of 5175 tests of the affected folders. The three failures (`deviceBranches`, `SummaryBlocks`) are the same on `next`. Screenshots checked in light, dark, narrow, hover and touch states.

## Integrated verification and delivery

**Verify:** independent review of both stages, then the affected checks.
**Evidence:** independent review with ten findings, all fixed: two missed daemon tests, folders of backend tasks, pull requests with Source control hidden, removal by Markdown link, kept tree reads, reads after a reconnect, paths from a subfolder, the remove button on touch, and a pull request that flashed. Not checked: a live backend Space and a real older daemon. The full suite was not run.
**Delivery:** merge into `next` in the main checkout per the chat's delivery policy.
