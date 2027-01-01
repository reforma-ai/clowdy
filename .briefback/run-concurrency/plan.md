# Run concurrency settings

CLO-1324. Working checkout: `/root/Clowdy/projects/clowdy`.

- [x] CLO-1325 (6faa79907). Add persistent device limits and apply them live. Default to 12 total and 6 per provider. Keep explicit deployment defaults, adaptive provider backoff and independent project limits. Verify command authorization, queue promotion, provider availability and persistence.
- [x] CLO-1326. Add total and per-provider controls under Delegation → Limits for the selected device. Verify value loading, saves, older devices, accessibility and rendered spacing at desktop and phone widths.

[Current behavior](research/current-behavior.md)

Verification covered live scheduling, process-cap bounds, persistence across restarts, relay compatibility, settings saves and error recovery, and desktop and phone rendering in the fixture.
