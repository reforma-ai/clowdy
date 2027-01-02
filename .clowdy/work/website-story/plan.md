# Website story

> Keep this plan current: check off outcomes, record scope changes, findings and evidence.

**Goal:** the website explains Clowdy section by section, and the demo on it changes its state as the visitor scrolls, like an endless onboarding.
**Approach:** first the content, with every section and state bound to a button on the demo's sample page. Then the final data in the Reforma Space. Then the page that plays it on scroll.
**Feature task:** `CLO-1403`
**Builds on:** `CLO-1234`, `.briefback/interactive-demo/plan.md`, `apps/demo/README.md`

**Decisions**
- The demo stays on the screen and the texts go past it. Reason: the user's idea of the page.
- Buttons before scroll. Reason: the content is cheap to change now, and the same list of states drives the scroll later (`apps/demo/src/site/story.ts`).
- One story from the first agent to production, in nine sections. A section has one promise and at most four states. Reason: everything important has a place and no section carries a list of features.
- The draft Spaces (Orbit, Storefront, Tidepool) stand in until Reforma has the states. Reason: the user keeps them as drafts.

**Assumptions**
- The page is in English first.

## The story

State: **ready** is on the sample page now, **to build** is not in the demo.

| # | Section | Promise | States | In Reforma |
| --- | --- | --- | --- | --- |
| 1 | Your agents | All your agents in one window | Everyone at work (ready). Usage charts (ready) | A busy Space: four providers, limits in the header |
| 2 | A team | Give one agent the goal. It brings a team | The lead (ready). A teammate's chat (ready). The board (ready, opens on Backlog, so work in progress is off the edge) | New page editor: lead on Claude, threads on Codex and Grok, a queued message |
| 3 | Decisions | They ask before they guess | A question with mockups (ready). Chart and calculator (ready). HTML mockup (ready) | Pick the look of the plans. How many sites get published |
| 4 | In parallel | Ten tasks at once, nobody in the way | A worktree that grows (ready). Changes (ready, its files are folded). Overview of a worktree (to build) | Page templates, dark editor |
| 5 | Tools | See the result without leaving the chat | Browser card (ready, but before and after show only when it is opened). Files (ready). Terminal (ready) | The fix of a broken preview, with both screenshots in the answer |
| 6 | Shipping | From a branch to production | Checks (ready). A failed test (ready). A release (ready). How far the agent may go (to build) | A domain of your own: pull request, graph of the workflow, merge, deploy, with Autopilot on |
| 7 | Memory | Tell one agent, and they all know | Notes (to build, the page is empty). Another agent in the same chat (to build). Skills (to build, the page is empty) | A note saved in one chat and used in another. Claude starts, Codex goes on |
| 8 | Anywhere | Close the laptop. They keep going | Background work on a server (ready). A command that waits (ready). Devices (ready). Phone (to build) | Nightly load test, database upgrade |
| 9 | Yours | Free, open source, no tracking | Color schemes (ready). The download button (to build) | The same Space in another color scheme |

## What `next` added, and where it goes

| Feature | Place |
| --- | --- |
| A new chat starts with the agent that has the most quota left | 1, in the text |
| Usage charts for tokens, cost, chats and worktrees | 1, a state |
| Overview of a folder or worktree | 4, a state |
| Graph of a GitHub Actions workflow | 6, part of the checks |
| Color schemes | 9, a state |
| Linux isolation of agents | 8, one line once it leaves preview |
| Password window for `sudo`, sign-in card of an MCP server in the chat | 8 and 7, details of a state, no text of their own |
| Stash, check-ins on long commands, device settings, hidden mascot, SSH key rotation | Not on the page. Useful at work, no reason to install |
| Automations | No section until it ships (`.clowdy/work/automations/`) |

## Claims to check before publishing

- The README marks several of these features as preview or awaiting integration: quota balancing, usage charts, worktree overview, other devices, color schemes. Each needs to be in Stable by then.
- The app says "mobile app coming soon" in Devices, so the text of section 8 does not promise a phone.

## Findings for the scroll

- The stories start when the demo loads, not when their section comes. By section 6 the agents of section 1 are done. Each state needs its own start, and has to come back when the visitor scrolls up.
- The demo is a frame and takes the wheel when the pointer is over a list or a chat, so the page would stop scrolling. It has to ignore the pointer until the visitor asks to try it.
- A switch of the Space is a bigger jump than a switch of the chat. With all states in Reforma the window stays and only its content changes.
- Below 1100 px the demo is under the texts on the sample page. The phone needs a layout of its own.

## Stage 1: the draft

**Stage task:** `CLO-1404`

- [x] `next` is merged into the branch
- [x] The texts of nine sections are on the sample page, and every ready state opens from its button
- [x] `show` of `<clowdy-demo>` opens a tab of the side panel or a page of Settings with a chat
- [ ] The user agrees with the sections, their order and the texts

**Verify:** `bun run build && bun run check` in `apps/demo`, which opens every state by its button.
**Evidence:** the check passes for 22 chats and every ready state. Looked at in light and dark, at 1600, 1440, 1000 and 390 px. 34 demo tests, types and lint pass. 1,767 app tests around the merged file: three timed out with the machine under load and pass alone. Not checked: the full suite, Safari, Firefox, a real phone.

## Stage 2: the Reforma Space

**Depends on:** Stage 1, the user's agreement.
**Stage task:** `CLO-1405`

- [ ] Every state of the story, the missing ones included, is in the Reforma Space
- [ ] The demo opens on it, and the draft Spaces are gone or kept as the user says

**Verify:** the same check, and screenshots of every state.

## Stage 3: the page that scrolls

**Depends on:** Stage 2.
**Stage task:** `CLO-1406`

- [ ] The demo stays on the screen and changes with the section, down and up
- [ ] Each state starts when its section comes
- [ ] The phone and reduced motion have a version of their own

**Verify:** scroll through the page in Chrome, Safari and Firefox and on a real phone.
