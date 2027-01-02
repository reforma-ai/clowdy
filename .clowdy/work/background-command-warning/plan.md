# Agent check-ins for long-running background commands (CLO-1369)

Clowdy already tracks commands reported by the agent and can send notes to a chat's live session. Managed project servers use a separate lifecycle. The user chose to prompt the agent so it can diagnose the command and decide whether to stop it or tell the user why it needs more time.

1. CLO-1371: Track when each live command first appears in the background. Once a command reaches 15 minutes and the chat is waiting for background work, send one internal note to the agent. Group commands due together. Reuse the existing live-session prompt path and clear pending checks when commands or their session end.
2. CLO-1370: Verify delivery without a user message, no duplicate, early completion, and stopped sessions using the scripted engine. Review and verify the integrated daemon change.

The daemon tests cover the once-per-command check-in, foreground deferral, finished work, cancellation, concurrent user messages, and a refused check-in racing with command completion. Independent review rechecked the concurrency fixes. On Linux with Bun 1.4.4, the 17 focused tests, daemon typecheck, and scoped Biome check passed. The related test file had 79 passes and the same 12 failures as the clean baseline `3f4a29e01` (74 passes). A live provider session was outside this check.
