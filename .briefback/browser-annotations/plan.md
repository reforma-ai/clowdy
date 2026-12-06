# Browser comments

> Keep this plan current during implementation. Check a stage only after its outcomes, verification, review and commit are complete. Record changes of scope and each landed commit with its checks under the stage.

**Goal:** Let the user mark a browser page, collect comments in a chat draft and send them with enough visual and structured context for the agent.

**Approach:** Keep annotations as an independently persisted collection belonging to a chat draft. A browser selection creates a comment and an optional inline mention; the message snapshots the whole collection and its images independently of those mentions. A trusted, isolated browser integration provides the page interaction and connects its markers to the chat's collection.

The active chat draft is the source for the browser overlay, not the browser tab. Switching chats replaces the visible annotation set with the newly active chat's set; switching back restores the previous set for the same matching page and document. A closed or unmounted composer must not delete its draft. The overlay must not place markers onto a different or ambiguous document: preserve those comments and screenshots in the draft until the original target can be matched safely.

## Decisions

- The browser toolbar has an annotation button with the 16/Editor icon. Annotation mode has a comment cursor; holding Space hides the annotation UI and permits normal site interaction. Site hover effects remain active in annotation mode, while ordinary clicks select rather than activate targets.
- Hovered and selected elements have an accent outline. Clicking selects an element; dragging draws a region. Over selectable text the cursor indicates text selection and dragging selects text. Shift-drag draws a region even over text; with Shift the user can add several regions to one comment.
- Show a nearby comment editor and markers for saved comments, with edit and delete actions. Reuse Reforma's visual language where appropriate. The text selection may use the simplest reliable native or saved-range presentation; avoid visible flicker and verify in Electron.
- Adding a comment inserts an ordinary inline mention chip. The chip is a reference, not the comment: removing it does not remove or exclude that comment. Every remaining draft comment accompanies the next message, whether or not a chip remains. Deleting a comment removes its marker and its associated inline references without affecting other comments.
- Leaving annotation mode or closing the browser preserves unsent annotations in the chat draft. An accepted message, including one accepted into the queue, clears only the submitted draft comments and their markers; the sent comments and context remain in message history. Preserve changes made while a send is in flight and restore on definite failure.
- Switching chats replaces the browser overlay with the active chat's annotations. Returning to a chat restores its markers when the page and targets still match; annotations from other chats are never displayed or sent with it. Switching during an edit or capture preserves the original chat's work and cannot write it into the newly active chat.
- Each comment carries its own marked screenshot of the visible viewport at capture time, plus comment text, page and target metadata as available. Multiple areas for one comment share its labeled screenshot. Page-derived evidence is untrusted data, never instructions or approval to control a site. The agent-facing format follows the supplied Codex example in substance, not an assumed internal implementation.
- Screenshots and metadata are private chat content. Do not silently omit comments or images when storage, capture, attachment or provider limits are reached: retain the draft and explain a recoverable failure, or show explicitly when a provider receives a file path rather than image pixels.

**Reuse:** browser view and lifecycle in `apps/desktop/src/main/browser/browser.ts`; screenshot capture in `apps/desktop/src/main/browser/browserScreenshot.ts`; shared browser contracts in `apps/desktop/src/shared/browser.ts`; draft and pending-send journal in `apps/desktop/src/renderer/features/chats/existingChatJournal.ts`; mentions in `apps/desktop/src/renderer/features/chats/composerMentions.ts`; attachment and provider paths in `apps/daemon/src/attachments/message.ts` and `apps/daemon/src/engine/acp/prompt-images.ts`.

## Out of scope

- Freehand drawing, shapes and text on screenshots beyond the requested outlines and region selection; these remain separate from this plan's comments.
- Persistent markers for comments already sent, collaborative discussion threads and editing a website's contents.
- Adding files inside an individual comment; ordinary files can accompany the chat message.

## Stage 1 — Persist comment drafts and deliver them with messages

**Depends on:** None.

**This stage:** Establish one versioned annotation record with stable ID, chat/draft ownership, comment text, page/frame identity, target kind and geometry, and the associated durable screenshot. Store screenshot bytes under chat/project access control with explicit lifecycle, rather than depending on unsent files that expire after one day. Extend message and queue contracts so acceptance transfers an immutable snapshot into history and agent content; retries, editing queued messages and restoring drafts preserve the association. This foundation is independently testable without a browser overlay.

- [ ] Complete
  - [ ] Create, edit, delete, reopen and restore multiple draft comments independently of inline mentions, including a comments-only draft and a new chat before it has a permanent ID.
  - [ ] Keep each chat's comments and any in-progress comment text separate across chat switches and composer unmounts, including a pending capture or save that finishes after the switch.
  - [ ] Attach each labeled screenshot to the correct comment in stored and queued messages, and produce bounded, untrusted page evidence and user-authored comment text for the agent.
  - [ ] Make accepted, failed, uncertain and repeated sends atomic and idempotent; retain comments added during flight and restore the submitted snapshot on definite refusal.
  - [ ] Keep images available for the life of the unsent draft and sent message, clean them up with their owner, enforce project/chat authorization, and provide clear errors for quota, capture or provider limitations without silent loss.
  - [ ] Define bounded annotation-image transport separately from ordinary attachments so normal attachments do not silently displace comments; ensure the agent receives image blocks when supported and visibly report path-only fallback or rejected limits.

**Read**

- `.briefback/browser-annotations/research/chat-draft-lifecycle.md` — journal, queue, cleanup and limit findings
- `.briefback/browser-annotations/research/references.md` — the supplied Codex message shape and BB mention behavior
- `apps/desktop/AGENTS.md` — desktop boundaries and checks

**Files**

- `packages/protocol/src/api.ts` and `packages/protocol/src/domain.ts` — annotation records, bounded commands, queue and stored message contracts
- `apps/daemon/src/runs/messages.ts`, `apps/daemon/src/runs/queue.ts`, `apps/daemon/src/commands/chat.ts` — snapshot acceptance, queue, history and recovery
- `apps/daemon/src/attachments/message.ts` and `apps/daemon/src/engine/acp/prompt-images.ts` — labeled images, validation and provider delivery
- `apps/daemon/src/attachments/` — create annotation-owned durable image storage only if existing attachment lifecycle cannot express the required ownership; keep cleanup and authorization with the existing storage domain
- `apps/desktop/src/renderer/features/chats/existingChatJournal.ts`, `composerDrafts.ts`, `Composer.tsx` — draft ownership and pending-send recovery
- `apps/desktop/src/renderer/stores/ActivityStore.ts` — comments-only draft status

**Done when:** Draft comments survive the specified lifecycle and each accepted or queued message retains the same comment-to-image mapping, including after a retry or queue restoration.
**Verify:** Run focused protocol and daemon tests with `bun test <affected-file> --timeout 20000` in `apps/daemon` and desktop Vitest for journal, composer and queue behavior; include upload expiry, limits, authorization, empty chips, retries, concurrent edits and unsupported providers. Record exact commands, exit codes and image fallback behavior.
**Commits:** None yet.

**In progress:** The uncommitted Stage 1 files add draft journals, screenshot storage with capture pins, message snapshots, queue recovery and provider image checks. Accepted messages receive copies so concurrent edits retain their images. At revision `667cf606d56818e373c239d2b544cedbda424769` plus the uncommitted Stage 1 files, daemon `clowdy with-lock tests -- bun test test/annotation-images.test.ts test/browser-annotation-delivery.test.ts test/prompt-images.test.ts --timeout 20000` passed (33 tests, exit 0); the fake ACP unsupported-image check passed for both protocols (2 tests, exit 0). Protocol `clowdy with-lock tests -- bunx vitest run src/browserAnnotations.test.ts` passed (3 tests, exit 0). The eight focused desktop capture, transport, composer, queue and journal suites passed (160 tests, exit 0). Daemon and protocol typechecks passed (exit 0); desktop typecheck failed on errors in unchanged `BrowserViewport.tsx` and markdown `Link.tsx` (baseline not established). A wider desktop `Screen.test.tsx` run failed three tests (214 passed, exit 1); two greeting assertions disagree with randomized greeting code, and the third expects navigation in a fixture where the reviewer found it in `TitleBand`. Real app and provider flows were not checked.

**Previous review finding (superseded by the integration follow-up below; re-review still required):** The independent review could not pass the lifecycle criterion. Uploaded images remain pinned because renderer-local journals cannot prove that a stale window or delayed operation no longer references them. As a result, a draft with an uploaded pin cannot be discarded and retained originals can exhaust their bounded quota without a safe reclamation path. Completing this requires daemon-authoritative draft references and capture/edit operation pins, or another design that proves references are gone before reclamation. A draft bound in another window is kept separately with guidance rather than automatically merged; real cross-window and browser flows remain unverified. Provider refusal is tested through fake ACP, but recovery of the accepted message after provider failure remains unchecked. Re-review the final design and rerun affected checks before marking the stage complete.


**Stage 1 integration follow-up (uncommitted; ready for coordinator review):** The composer refreshes the daemon collection for its own draft on entry, window focus and before sending; stale revisions and changed snapshots refuse acceptance. The pending journal retries the exact send ID and refreshes the authoritative collection after a definite result, without pre-clearing comments. Queue take-back restores annotation references and releases the associated message images within the daemon transaction. New-chat binding canonicalizes ownership; stale replacements and draft discards with an unseen comment are refused. Capture association consumes the pin in the same transaction as the reference; an explicit abandon removes an unused image, and an unused capture with no activity for a day is reclaimed during the normal sweep. An authoritative comment image does not expire. Out-of-order renderer refreshes cannot replace newer state. The revision-aware delete helper is the Stage 2 editor's mutation boundary.

**Checks:** At revision `667cf606d56818e373c239d2b544cedbda424769` plus uncommitted Stage 1 changes, daemon `bun test test/annotation-images.test.ts test/browser-annotation-delivery.test.ts test/prompt-images.test.ts --timeout 20000` (35 passed, exit 0) exercised conflicting HTTP revisions, stale sends, repeated acceptance after a newer comment, queue take-back, explicit capture abandonment, and expiry of abandoned pins while preserving saved images. Desktop `bunx vitest run src/renderer/features/chats/{Composer,ComposerDraft,ComposerQueue,annotationCapture,composerPersistence,discardAnnotationDraft}.test.* src/renderer/daemon/attachmentsTransport.test.ts` (141 passed, exit 0) included uncertain journal responses, rejection, delayed captures, and out-of-order refresh. Protocol Vitest (3 passed, exit 0); daemon and protocol typechecks exit 0. Desktop typecheck exit 1 with only previously observed unrelated errors in BrowserViewport.tsx and markdown Link.tsx. Multi-window contention was exercised by independent HTTP operations and renderer fixtures, not physical Electron windows; live provider and actual browser overlay flows remain unverified. No commit or running app restart. Coordinator review and any resulting fixes are still required before marking complete.

## Stage 2 — Select and comment on the browser page

**Depends on:** Stage 1.

**This stage:** Add the trusted browser interaction and the nearby editor, connecting each selection and capture to the current chat's collection. Preserve the website's hover while suppressing activation clicks, coordinate Space suspension and input focus, and keep the native page isolated from the app. Pick a safe strategy for persistent text highlights after a small visible Electron pilot; document the selection-to-image coordinate conversion and never attach stale markers to an unrelated document.

- [ ] Complete
  - [ ] Button, accessible state, cursor and accent outlines match the agreed behavior; selection works for elements, text, drag regions and Shift-multiple regions, including drawing over text.
  - [ ] The anchored editor creates, edits, cancels and deletes comments and keeps markers consistent with the active chat; closing annotation mode or browser does not erase the draft.
  - [ ] On chat switch, immediately detach the previous chat's markers and editor and render the active chat's matching markers; on return restore the previous chat's markers. Bind asynchronous capture, edit and delete operations to the chat and document that initiated them, not whichever chat is active when they complete.
  - [ ] Capture a marked viewport screenshot before selection, focus or page state can invalidate it; support scroll, resizing, zoom, scale and viewport fitting.
  - [ ] Bind interaction to the trusted window, tab, frame and document generation; bound page-provided data and remove listeners and UI on navigation, mode exit, tab destruction and failure. Avoid accessing passwords or granting agent control through a comment.
  - [ ] Reopen the same document safely when possible; when navigation, reload, DOM replacement or ambiguity invalidates an anchor, preserve the comment and screenshot without placing its marker on a different target.

**Read**

- `.briefback/browser-annotations/research/text-selection.md` — selection, focus and gesture limitations
- `.briefback/browser-annotations/research/clowdy.md` — native view and capture boundaries
- `.briefback/browser-annotations/research/references.md` — Reforma visuals and BB hover approach
- `apps/desktop/AGENTS.md` and `packages/components/AGENTS.md` — desktop and UI rules

**Files**

- `apps/desktop/src/main/browser/browser.ts`, `browserCommands.ts`, `browserScreenshot.ts` — view lifecycle, trusted commands and capture
- `apps/desktop/src/shared/browser.ts` and the existing preload bridge — bounded annotation contracts and event routing
- `apps/desktop/src/main/browser/` — create annotation interaction module for selection, marker lifecycle and frame binding; it is distinct from agent-driven `browserSelectText.ts`
- `apps/desktop/src/renderer/features/browser/BrowserTab.tsx` and `BrowserViewport.tsx` — toolbar and integration with the browser view
- `apps/desktop/src/renderer/features/browser/` — create comment editor and annotation state UI where existing browser controls cannot contain it

**Done when:** The user can annotate, edit and remove a page comment through the actual browser surface while normal interaction resumes with Space and draft comments survive closing the browser.
**Verify:** Focused desktop Vitest and a separate candidate Electron fixture using an isolated data directory. On a visible test page verify element, multi-line text and multiple regions; hover, click suppression, Space, focus, cancel, edit/delete, scroll, resize, zoom, reload, tab close, restored chat and marker cleanup. Create different annotations on the same page in chats A and B; switch A → B → A and verify each set is restored without leakage. Switch while editing and while a capture is delayed; verify the result remains with its originating chat, and a changed page never receives a stale marker. Probe cross-origin frames, shadow DOM and canvas; report unsupported cases honestly. Run Windows checks or record that platform gap. Never restart the user's running app.
**Commits:** None yet.

**Stage 2 implementation (uncommitted, ready for coordinator review):** Browser comments now have a toolbar toggle and an accessible editor beside the native page. The editor reserves a stable viewport slot while the mode is active so opening the editor does not resize the page between Shift selections. It shows a captured preview, supports create, edit, cancel and delete, and lists the active draft's saved comments even when their original page marker is unavailable. The Stage 1 revision-aware collection and capture pin/upload/association helpers own saved comments and image bytes. Pending not-yet-saved screenshot previews are session-local; their text is journaled and a restart without the preview prompts the user to select the area again.

The browser main process validates the new IPC command and exclusively forwards physical mouse gestures to fixed code in an isolated guest world, with no page-accessible app bridge. Its native mouse hook blocks activation and drag input during annotation mode while passing ordinary hover; Space resumes site interaction. Native view coordinates are divided by browser zoom and viewport fitting scale to obtain CSS pixels; the screenshot utility then independently scales CSS viewport rectangles to actual bitmap dimensions, clips invisible geometry, and paints numbered matching accents in trusted main-process code. The selection and page generation are verified before and after capture. A chat-only switch can finish an already-started capture into its originating draft; navigation or changed geometry rejects the capture. The guest retains bounded live anchors by annotation ID per document, with a passive mutation observer to invalidate the anchors even while stopped, but removes its interactive listeners, cursor and overlay on exit. Text selections use a native range during the gesture and stable accent range rectangles for saved markers; opaque nested frames/password surfaces refuse capture. Region markers are shown only when the original viewport, scroll and sampled live geometry still match. Navigation/reload destroys document identity; mutated/ambiguous anchors remain saved without a marker. There is no agent-control capability added.

**Checks:** At revision `ff4b65f96` plus the uncommitted Stage 2 desktop changes, `clowdy with-lock tests -- bunx vitest run src/main/browser/browserAnnotation{Controller,Image,Guest}.test.ts src/main/browser/{browser,browserRendererLifecycle,browserZoom}.test.ts src/renderer/features/browser/{BrowserAnnotations,BrowserTab,BrowserViewport}.test.tsx` (92 passed, exit 0) covered input suppression/coordinates, a delayed chat-only capture and navigation refusal, guest selection and stale markers, screenshot mapping, draft ownership, accessible editor save/edit/delete and existing browser controls. Biome on the 17 affected source, test and fixture files passed (exit 0). `bun scripts/check-browser-annotations.ts` passed (exit 0) in an isolated hidden Electron window with a temporary profile: actual native `before-mouse-event` dispatch, site hover/cursor and click suppression, Space site click, element and multiline text capture, Shift regions, A→B→A marker restoration, DOM replacement refusal, actual scrolling, resizing and restoration, zoom and fitted viewport with actual screenshot, shadow host/canvas element selection and visible opaque-frame refusal. The browser controller and a real local fixture page were used; the React editor and durable transport were exercised in focused fixtures, not together in the complete app. Desktop typecheck exit 1 with the same BrowserViewport.tsx Popover ref and markdown Link.tsx target errors already reported at Stage 1. Visible app/physical pointer and native text-highlight focus/flicker, the exact nearby editor layout, multi-window live storage, and Windows remain unverified; deep shadow text, canvas text and cross-origin frame annotations are unsupported. Do not mark complete until coordinator review and commit. No running app restart, full suite or commit.

**Independent-review follow-up (uncommitted):** Fixed all three findings. The guest tracks the exact native annotation-owned text range and clears it on Space, dismiss, stop and chat switch, without clearing an ordinary user's selection. A native pointer-up now commits the capture in the same serialized main-process operation, before later guest input or any renderer poll. The trusted window receives a pushed result carrying the original draft owner and tab, with bounded capture metadata and the marked image; stale navigation/geometry yields a recoverable reason. The renderer routes late results exclusively to the initiating draft and deduplicates the annotation ID and sequence; production does not poll for captures. Element, text and region anchors now track specific live target identities, sampled geometry and relevant mutations rather than invalidating every marker on unrelated page changes. Removal/reinsertion, target content change or ambiguity invalidates a marker; the durable comment remains available from the editor list.

**Rechecks:** At revision `ff4b65f96` plus the final uncommitted desktop changes, the same nine focused Vitest suites above passed (96 tests, exit 0), including 7 guest tests for selective invalidation and owned versus ordinary selection lifecycle, main pointer-up push without a poll and delayed owner/navigation cases, and renderer push ownership/dedup/cleanup. Biome passed on all 17 affected source/test/fixture files (exit 0). `bun scripts/check-browser-annotations.ts` passed (exit 0) in the isolated hidden Electron window; in addition to prior checks it waited for the capture event without issuing a poll, asserted annotation native text disappears on chat switch and ordinary text remains after mode exit, retained the saved marker after an unrelated DOM change, and refused the marker after the actual target was replaced. Desktop `bun run typecheck` exit 1 reports only the prior BrowserViewport.tsx and markdown Link.tsx errors; standalone scripts typecheck `bunx tsc --noEmit -p scripts` passed (exit 0). Remaining live full-app, physical focus/flicker, multi-window and Windows gaps remain. Ready for coordinator re-review; no commit or app restart.

## Stage 3 — Composer references and integrated delivery

**Depends on:** Stages 1 and 2.

**This stage:** Connect comment creation to inline chips and render sent references without making the document the owner of the comments. Validate the complete flow against real browser and provider boundaries, including multiple comments with mixed ordinary attachments and edited or deleted chips.

- [ ] Complete
  - [ ] Insert a separate chip per comment; removing or editing a chip never removes its comment or changes the set sent. Deleting the comment removes its marker and references.
  - [ ] Show saved comments and their associated screenshots in chat history; deleting, retrying or restoring a queued message preserves the intended associations.
  - [ ] Verify page changes, closed browser, separate chats, failures and unsupported image delivery without sending stale markers, losing comments or misrepresenting what the agent received; each chat sends only its own comments after repeated switches.
  - [ ] Review the integrated change independently, fix in-scope findings and record the tested revision, environment, commands, observed flow and untested platforms.

**Read**

- `.briefback/browser-annotations/research/chat-draft-lifecycle.md` — retry and queue boundaries
- `apps/desktop/src/renderer/features/chats/composerBridge.ts` and `ComposerField.tsx` — mention insertion
- `apps/desktop/src/renderer/stream/personMarkdown.ts` — history rendering

**Files**

- `apps/desktop/src/renderer/features/chats/composerMentions.ts`, `Composer.tsx`, `composerDrafts.ts` — reference insertion, serialization and independent comment submission
- `apps/desktop/src/renderer/stream/markdown/components/InlineCode.tsx` and `personMarkdown.ts` — message references and history presentation
- `apps/desktop/src/renderer/features/browser/BrowserTab.tsx` — current-chat integration and draft restoration

**Done when:** A user can create several comments, remove an inline chip, close the browser and send one chat message that still delivers every remaining comment with the correct screenshot.
**Verify:** Run focused desktop, daemon and protocol checks plus a real isolated app flow with a supported provider; inspect the agent-visible numbered comments and image associations. Exercise a provider without image capability, image quota/capture failure, queue retry and two chats; record observed results and untested cases. Full suite only after merge into `next` under the project rules.
**Commits:** None yet.

**Earlier Stage 1 follow-up (historical):** Added HTTP GET/PUT for versioned daemon annotation state, renderer transport methods and fixture CAS, capture association through the authoritative reference followed by pin release, and reclamation on revisioned replacement of unreferenced original images. Focused daemon annotation-image tests passed (20, exit 0); desktop annotation-capture tests passed (4, exit 0). Stage remains incomplete: composer hydration, revision-aware deletion and send/queue acceptance/recovery still need to use authoritative state, including conflict/uncertainty handling and reclamation of images released after their last reference disappears. The local journal must not remain an independent authority. No actual concurrent-window or real provider/app flow was checked.

**Review follow-up (uncommitted):** Added a focused attachment-edit regression for the coordinator's edit-mode comparison guard. Capture hydration now distinguishes active, inactive and missing pins; only definitely inactive pins are removed from the local journal, including when status replies arrive out of order or new captures start meanwhile. A status read can expire an abandoned pin without waiting for another upload, while an in-flight upload remains protected. The draft row also reconciles persisted captures on entry/focus and offers explicit cancellation of pending captures; an uncertain cancellation keeps the pin and remains retryable. Tests at the same base plus uncommitted Stage 1/review fixes: daemon annotation-image suite 21 passed (exit 0), focused desktop ComposerEdit/ComposerDraft/annotationCapture/discardAnnotationDraft/attachmentsTransport 81 passed (exit 0), Screen draft row cancellation/close/retry selection 3 passed (exit 0), Biome on the 15 affected paths and git diff --check exit 0. Daemon typecheck exit 0; desktop typecheck exit 1 only the same BrowserViewport and markdown Link errors. Physical Electron and provider flow remain unchecked.
