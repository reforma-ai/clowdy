# Copilot

Not on `PATH`. npm `@github/copilot@1.0.119` is a loader (`npm-loader.js`) plus an optional native `@github/copilot-darwin-arm64` of about 221 MB unpacked. The native tarball was not downloaded. Install scripts were not run. No `--help` this pass.

The real check is `.briefback/provider-trial/copilot.md` on 1.0.119. This page does not redo it.

## Standing instructions

Trial `initialize`: `sessionCapabilities` `close` and `list` only. No `title`, no `resume`, no `fork`, no `systemPrompt`. No system-prompt field on `session/new`. Clowdy's preface became the visible title "Clowdy is a desktop app…", which is how you can see the preface is the only text the agent received as instructions.

No CLI flag was read this pass. A config or env var that injects instructions for one process was not established. Do not write `~/.copilot`.

Pick the first-message preface.

`session/new` writes `~/.copilot/session-state` even with no prompt (trial). This pass did not call `session/new`.

## One-shot

Not checked. The trial used ACP, not a print command. Flags for no tools, no session, JSON output, and a system prompt are unknown until `copilot --help` is run from an installed binary.

## Titles

Trial: the title is the start of the first message, sent from the beginning. It is not described as a model call. `/rename` sends `session_info_update`. The chat-title switch is off, and the agent still publishes that truncation.

A separate title-generation flag was not looked up in a binary this pass.
