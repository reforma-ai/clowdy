# CLO-1020 bounded input follow-up

This is the next extraction after granted observation, not implemented by this slice.

Use the existing BrowserAction type/key variants as the page-action contract. Text remains bounded by MAX_BROWSER_TYPED_CHARS, key strings by the existing 64-character key schema. Agent refs continue through BrowserAgent's current resolve/focus and user-serial guards before reaching the primitive. The human viewer uses the focused document (equivalent to ref:null), after its existing viewer revision/crop admission and manual takeover revokes the run grant. Do not let the viewer manufacture an agent ref, lease or run identity.

Extract the existing browserInput.ts keyEvent mapping into a CDP-only shared input leaf with no changed native call sites initially. A text primitive sends Input.insertText; an editing-key primitive uses the same modifier/key/code/virtual-key and text rules as Desktop, pairing keyDown/keyUp. Limit the first human-viewer key surface to Enter, Tab, Escape, Backspace, Delete, arrows, Home/End and their existing supported modifiers. Do not create a second keyboard parser or browser dispatcher.

The primitive must preserve press/release cleanup: dispatch release even if press rejects, observe failed press immediately, await release acknowledgment before returning press failure, bound acknowledgment and fail closed if a release cannot be confirmed. Revocation blocks new input but must not skip release of an already dispatched key. The host supplies guard and unsafe-cleanup handling. Retain Desktop's existing #pair and Electron-specific close/quarantine handling until the shared primitive can express the same guarantees; paste, native drag, clipboard and system input remain unchanged.

Hosted human transport has no text/key variants today. Add bounded transport variants using the existing page-action schemas only in a coordinated protocol stage; no extra agent tool or arbitrary CDP endpoint. Both viewer and admitted hosted agent call the same primitive after their respective authority checks. Preserve all in-review Auto geometry and its viewport revisions.

Verify text entry and editing keys on the same granted target, Unicode insertion, invalid/over-limit text and key rejection, takeover between down/up, failed/hung press and release, no late input after revoke, and an unrelated run unable to name the target. Use disposable sandboxed Chromium and the normal Electron entry, including existing native action regression tests. Actual viewer UI/transport wiring follows its contract review.
