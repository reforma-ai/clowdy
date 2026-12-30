# Declarative widgets in chat answers

**Goal:** An agent can put cards, tables and charts directly inside an answer, with local controls such as a period selector.

**Feature task:** `CLO-1164`

**Research:** [OpenDIL for declarative chat widgets](research/opendil.md)

## Decisions

- Use OpenDIL 0.5.1 in its isolated rendering mode. Keep the app's content policies and scope the frame policy to the runtime path.
- Use fenced `clowdy-ui` blocks in assistant Markdown. Keep their DIL source in the existing transcript. Older clients and code samples retain a plain source representation.
- Let a widget appear as its content streams in. Interaction changes local state. Reopening a chat restores the widget from source with its initial state.
- Use a bundled on-demand skill for syntax and examples. Freeform HTML applications and actions that reach outside the answer are outside this release.

## Stage 1 – Render and serve widget blocks

**Task:** `CLO-1165`

**Assignment:** Coordinating chat, worktree `kachurun/research-generated-chat-ui`.

- [x] Route widget blocks through `packages/app/src/stream/AssistantMessage.tsx`, `Markdown.tsx` and `markdown/components/CodeBlock.tsx`. Keep other Markdown surfaces on the ordinary code path.
- [x] Bundle the matching frame runtime through the three Vite configurations and serve it with the scoped policy in the desktop and hosted web entry points. Display source if the frame cannot render.
- [x] Verify exact-route CSP, ordinary code blocks, streamed interaction, source fallback, rendered spacing and overflow at desktop and phone widths.

**Commit:** `e14b405af` – render declarative widgets in answers.

## Stage 2 – Teach agents the widget format

**Task:** `CLO-1167`

**Depends on:** Stage 1.

**Assignment:** Coordinating chat, same worktree.

- [x] Add a bundled skill with a tested example and document the feature in `README.md` and `CHANGELOG.md` as awaiting integration.
- [x] Verify skill discovery and the documented example in the real assistant message renderer.

## Stage 3 – Match the design system and add a switch

**Tasks:** `CLO-1164`, `CLO-1165`, `CLO-1167` (follow-up in the coordinating chat).

- [x] Put Onest and `widgetFrame.css` into the frame, and send the tokens that the stylesheet names. Widgets use Contrast and neutral tones, and terracotta is only the focus.
- [x] The agent decides on a frame. It is not the default (user's decision, 2026-12-30).
- [x] Settings > Chat has Widgets in answers, on by default and kept by the account (`devicePreferences.ts`). Each device follows it with its switch of the `clowdy:chat-widgets` skill. Off, the skill leaves the agent prompt, and widgets already in a chat still render.
- [x] Measured the components in light and dark, at desktop width, 390 px and the 125% phone scale. Web, desktop and mobile builds carry the four font files and the stylesheet. Native devices were not run.

## Integrated verification and delivery

The focused Markdown suite passed 50 tests, desktop and hosted web policy suites passed 5 each, and the skill package suites passed 35. App and scripts type checks and targeted Biome checks passed. The normal agent prompt includes the new skill. Independent review found a renderer remount at stream completion, partial fence delimiters, a disabled fallback callback and a missing third-party notice. These were corrected before delivery.

Desktop, web and mobile production builds emitted the matching runtime files. A follow-up asset check verified that the style adjustment for proportional figures preserves the original bootstrap, CSP and script. An isolated Chrome chat fixture served through the hosted web and desktop protocol handlers rendered the skill's example. It held the selected period through streamed closing backticks and completion, restored the widget at its initial state on chat reopen, and showed the source on a blocked runtime. The desktop preview had matching 17 px title and control insets and a 40 px period selector. The dark 390 px viewport fit the widget in a 350 px frame without horizontal overflow.

Native iOS and Android interaction was not run. The desktop protocol change requires a new installer before OTA can deliver the feature. Verified changes are committed on the coordinating chat branch.
