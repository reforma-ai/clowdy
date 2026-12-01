# Planner instrumentation

Research snapshot: 2026-12-01. Question: can a disposable copy of the pinned Claude 2.1.328 executable be instrumented enough to show which `sYn` check rejects the synthetic resume?

No. The embedded JavaScript is not the code that runs. The planner branch was not observed, and no on/off control of that branch was built.

## What was changed

The installed binary was not written. Its SHA-256 is still `e85547190ef8cd983033ba61b17194045a6fea00035da349efeabed86badacc9`.

`/tmp/clowdy-idle-probe/claude-instr` is a copy of `@anthropic-ai/claude-agent-sdk-darwin-arm64@0.3.328@@@1/claude`. The original signature is Developer ID team `Q6L2SF6YDW`, hardened runtime. After each edit the copy was re-signed ad hoc (`codesign --force --sign - --options runtime`) with the original entitlements: JIT, unsigned executable memory, library-validation disabled, Apple events, and audio input. The re-signed copy runs under the same seatbelt and loopback stub as the earlier probes.

The string `[session-notices] advertise=` occurs twice. Offset `322736307` is inside the embedded source template. Offset `135725806` is in a length-prefixed string table. Edits were one byte, `advertise=` to `advertisE=`, and only one offset at a time.

## What ran

Both checks were one `--bare -p --resume` of the existing synthetic transcript, with `DISABLE_TELEMETRY=1`, `CLAUDE_CODE_GB_DISK_CACHE_WHEN_TELEMETRY_OFF=1`, and `tengu_jiggly_blossom` set to `on`. They were checks of the patch, not new measurements of the edit.

Source-only patch, exit 0 in 0.62s. Debug at `2026-12-01T14:52:16.309Z` still printed `advertise=`.

That source byte was restored. The string-table byte was then patched. Exit 0 in 0.59s. Debug at `2026-12-01T14:52:35.041Z` printed `advertisE=`.

So the process prints the string-table copy. The JavaScript text in the binary, including `function sYn` and `function yqt`, is not the program that runs. Each module is marked `// @bun @bytecode`. Changing that text does not change behavior. A trace of `yqt`'s value or of `sYn`'s return would have to be inserted into the bytecode. This copy does not expose that bytecode as something that can be patched by editing the source, and the string table only supplies existing literals. Renaming a literal that the planner never prints does not show which check failed.

The copy still has the string-table byte changed. Nothing from that edit applies to the unmodified binary. The installed executable was not part of either run.

## What remains unknown

Which `sYn` check rejects the resume is still unknown. The earlier disk-cache runs already showed that a sibling key in the same config object is served with source `disk`, and that the request still omits `clear_tool_uses_20250919`. Those runs are in [disk cache while telemetry is off](disk-cache-predicates.md).
