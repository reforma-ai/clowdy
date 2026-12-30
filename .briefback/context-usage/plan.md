# Context usage and expired-cache summaries

Feature task `CLO-1190`. Working branch `clowdy/dev`.

Info currently falls back to a timing-only group when the context reading is missing. Its footer already has an indeterminate progress bar for edits that invalidate a reading. Manual compaction currently selects the provider command from its capabilities, while sending a message can use the provider cache lifetime and recent compaction events to choose a fresh session.

## Info footer · `CLO-1191`

- [x] Keep the Context usage group for every selected chat and honor the existing Info visibility preference. Use its indeterminate bar whenever token usage is unknown.
- [x] Keep run timing in the group heading. Show the existing Summarize action without parentheses from 100,000 used tokens, using the same threshold as the composer.
- [x] Verify the Info footer and composer with focused app tests and inspect the empty and measured states in the fixture renderer.

`InfoTab.tsx` owns the footer and visibility. `SummaryBlocks.tsx` owns the readout. `contextUsage.ts` holds the shared threshold. Delivered in `d84205ba7`.

## Fresh-session handoff · `CLO-1192`

- [x] Share the expiry rule with send, including recent provider compaction. Manual Summarize explicitly requests compaction, so the automatic refresh preference does not gate this action.
- [x] Choose the compaction path when the command runs, including queued requests. Preserve native compaction while the cache is warm and reuse the existing compact handoff when it is cold. The next turn uses the existing transcript handoff prompt.
- [x] Verify the actual command, handoff marker, next message and queued compaction with the daemon harness.

`runs/messages.ts` owns expiry and handoff. `runs/queue.ts` executes compaction. `commands/chat.ts` validates the command.

## Verification

- App tests for the Info context block, timing, composer indicator and compaction action passed (56 cases). App type checking passed.
- Electron's fixture renderer verified the initial loading bar, the 21,400-token readout and the 100,000-token action at 1440 and 920 px. The footer kept its height across states and its meter stayed on the heading grid with 12 px side insets.
- The daemon context suite passed 57 cases. The added aged-queue case also passed on its own. Daemon type checking and Biome checks passed.
- Independent review caught a shutdown rejection and a guard that could skip automatic queued compaction at turn completion. Both were fixed and the daemon context suite was rerun.
