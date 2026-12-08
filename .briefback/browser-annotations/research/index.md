# Browser annotations research

The question is how to let a user mark browser elements or regions, collect comments in a chat draft, and give an agent enough context to act. This compares the supplied Codex and Reforma screenshots and a Codex prompt sample, Reforma's current code, BB's public plugin, and Clowdy's browser and composer seams. Snapshot: 2026-12-06.

BB already demonstrates the requested per-comment mention flow: it stores a record and resolves the mention to structured textual context. Its page script also preserves page hover by leaving the drawing layer pointer-transparent while intercepting clicks. Reforma supplies a cursor, region frame and anchored composer visual; its preview runtime and one-comment send flow are not drop-in replacements. Clowdy's browser is a native Electron view above its renderer, so a regular React overlay cannot simply be drawn over the page.

The user's Codex sample shows four numbered comment sections with typed page evidence and screenshot references, followed by the user's main request. In a response supplied by the user, Codex described seeing one annotated viewport screenshot per comment, with surrounding content visible. The image files were not available for independent inspection. Clowdy already sends validated image attachments as native image blocks to capable ACP providers, but its attachment limits and fallback path matter when many comments each need a picture.

The user also wants text comments in the first version and prefers native selection while it is active. Browser ranges provide selected text and line geometry; one headless fixture found that focusing an input in the same document cleared the selection text. Keeping selections visible while editing and after adding others, and distinguishing text from area drags, require further design and real Electron checks.

The user clarified that draft annotations belong to the chat independently of inline chips: removing a chip does not remove a comment or exclude it from the message, and closing the browser must not lose comments. The existing per-chat draft journal and pending-send recovery offer useful seams, but uploaded unsent attachments expire after a day, and the current message and queue models do not carry annotation records. See [draft lifecycle](chat-draft-lifecycle.md).

- [Reference implementations](references.md): observed screenshots and inspected source, including BB's metadata and event handling
- [Clowdy integration points](clowdy.md): native view, draft and mention serialization, and unresolved boundaries
- [Text selection](text-selection.md): native selection, focus, gestures, headless experiments and limits
- [Draft lifecycle](chat-draft-lifecycle.md): separate comment ownership, persistence, queue recovery, message history and screenshot limits

Key sources: Reforma `apps/front/src/editor/canvas/overlay/comment/CommentOverlay.tsx`; BB [`plugins/agent-annotations`](https://github.com/get-bb/bb/tree/25f95691505f2f062d74e07fa2f66a0c139a98ae/plugins/agent-annotations); Clowdy `apps/desktop/src/main/browser/browser.ts` and `apps/desktop/src/renderer/features/chats/composerMentions.ts`.

Open: the actual Codex image bytes and transport internals; behavior in cross-origin frames, shadow DOM, canvas, navigation, reload, zoom and dynamic reflow; what data should be retained, exposed, and sent for sensitive pages. The screenshots, prompt sample and user descriptions are evidence of visible behavior, not implementation details. No reference app or Clowdy flow was run in this research; source inspection does not prove live behavior or platform parity.
