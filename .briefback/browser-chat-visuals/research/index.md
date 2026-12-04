# Browser onboarding and chat visuals

**Question:** What can the desktop already reuse for first-use import, previews of sites opened from chat, and screenshots next to tool actions?

**Findings:** Browser settings already discover and import supported profiles. Tool-returned images already survive history, are authenticated, and have thumbnail and full-size UI. The stream currently separates image-bearing tool calls from ordinary action groups. The embedded browser has no agent-control or durable chat-preview event, so a screenshot cannot honestly be attached to the correct chat just from a browser tab opening. See [Onboarding](onboarding.md) and [Chat visuals](chat-visuals.md).

**Important paths:**

- `apps/desktop/src/renderer/features/browser/BrowserTab.tsx`, `BrowserSettings.tsx`, and `BrowserLinks.tsx`: browser mounting, import UI, and chat link routing
- `apps/desktop/src/renderer/stream/turns.ts`, `ToolGroup.tsx`, `ToolCard.tsx`, `ViewedImages.tsx`, `Worked.tsx`: folding and existing image presentation
- `apps/daemon/src/engine/acp/images.ts`, `runs/writer.ts`, `db/toolImages.ts`: bounded provider images and persistent retrieval
- `packages/protocol/src/domain.ts`: tool image references and limits; `apps/desktop/src/renderer/daemon/httpTransport.ts`: authenticated image fetch
- `apps/desktop/src/main/browser.ts`, `index.ts`, `browser-import/session-gate.ts`: native browser lifecycle, trusted IPC, and import exclusion

**Open questions and limits:** The user specifically deferred the drawing toolbar. Agent-controlled browser capture and takeover are tracked in `CLO-281`; no such production path was found in this checkout. Existing tool images are provider-supplied, not screenshots automatically captured for every action. This research read source and tests only; it did not run real agents, sign-in profiles, Windows, or a visual UI flow.
