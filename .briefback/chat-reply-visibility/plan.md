# Keep substantive assistant replies visible

Feature task: CLO-1321

A user should see a direct answer and the final report after work completes, even when the agent ran tools in between. A status-only update belongs under Worked for. Existing transcripts retain their previous grouping. See [current behavior](research/current-behavior.md) for the reported example.

## Stages

- [x] CLO-1322 (`4f5e553b3`): Add the progress convention to the agent prompt. The daemon recognizes a standalone `:::progress` block, writes clean text and optional presentation metadata, and excludes progress from final reports and rewind points.
- [x] CLO-1323 (`c89b947a3`): Use the metadata when folding a completed turn. Verify the reported conversation with a direct reply, tool calls, a progress update and a final report.

## Verification

Daemon: 28 passing tests across turn ending, event supersession, and native agent streams in an isolated copy of `d035e1653` with the daemon changes overlaid. Daemon typecheck passed. The wider test run encountered existing provider-attribution expectation mismatches. No live provider run was performed.

App: 163 passing stream tests. Fixture renderer inspected at 1280px collapsed and 390px expanded. Direct reply and final report were both visible, and progress appeared on expansion. The shared text inset matched at both widths. App typecheck reported the existing `Screen.test.tsx:4763` error. Biome and independent review completed for both stages.
