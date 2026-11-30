# Native image attachments

**Goal:** Deliver attached images directly to capable agents without requiring an image-reading tool call.

**Approach:** Carry attachment references with the pending prompt and resolve them at delivery. Negotiate support through the agent protocol rather than agent names. Retain path-based delivery for unsupported content and capabilities, and never store image bytes in the database.

**Decisions**

- Claude, Codex, Cursor and future ACP agents use the same capability-based path.
- A prompt and its attachment references remain together through queues, steering, retries and recovery.
- Do not resend after ambiguous acceptance. Agent capabilities do not establish whether every selected model accepts images.
- Question answers need the same behavior as chat messages, including the live tool bridge and resumed questions.
- Migration 38 adds pending attachment IDs. Verify against an isolated database; older daemons may reject the upgraded database.
- Use conservative native payload limits and keep the original paths for files that cannot be sent natively.

## Stage 1 — Shared delivery and question answers

- [ ] Carry attachment references durably and atomically with pending prompts.
- [ ] Encode validated images only when the ACP session advertises support; retain path fallback for other files and agents.
- [ ] Cover new sessions, resumed sessions, queues, steering and recovery with protocol-level tests.
- [ ] Carry image content through live question tool results and resumed question prompts.
- [ ] Check mixed attachments, unsupported inputs, missing files and ambiguous failures.
- [ ] Review, build and verify the integrated result in an isolated candidate.

**Done when:** An image reaches a capable agent as an image block across message and question-answer delivery paths, and an agent without the capability receives a readable path.

**Verify:** Focused daemon attachment, queue, recovery, question and ACP tests; full affected checks; isolated real-agent flows.

The bridge capability handshake is shared by message delivery and live question answers, so these parts form one review and commit boundary.

**Known gap:** Existing steer/send handling treats an ambiguous transport error like a refusal and can retry a message. The image change does not establish exactly-once delivery for that case. Real Codex can also choose to open a file even when the image was delivered natively.

**Evidence:** On the candidate based on `86b9f330`, the complete daemon suite passed (3,067 passed, 9 skipped); focused ACP and attachment tests passed. Scratch Claude, Codex and Cursor sessions read a synthetic image without an image tool in normal messages; question-answer checks also returned the expected text, with Codex choosing the image tool in one of two runs. The scratch scripts were terminated after their teardown did not finish promptly (exit 143). The full affected gate over `d58c197b` failed on two stale system-skill assertions from a separate change; `CLO-377` tracks that work. Final integrated gate and Windows remain outstanding.
