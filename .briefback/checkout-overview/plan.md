# Folder and worktree overview

Feature CLO-1295. The approved design has New chat at the right of the header, actionable events first, active work and Git as applicable, and compact utility actions. See [research](research/current-screen.md).

- [x] CLO-1298 Build and connect the shared overview, place-specific navigation, recovery and compact actions. Verify primary action placement, archive, and unavailable states.
- [x] CLO-1297 Supply the selected checkout's activity, terminal, server and Git sections using existing data. Verify exact place scope and distinguish loading, quiet and failures.
- [x] CLO-1296 Review the integrated feature, run focused tests and measure rendered spacing at desktop and phone widths. Verify active, plain, quiet, missing and disconnected states as fixtures allow.


## Verification

- 13 focused overview tests passed across Screen and EnrolledSpace, including worktree-scoped terminal and new-chat navigation, archive, removal and offline recovery.
- App typecheck, scoped Biome and diff whitespace checks passed. Independent review findings on checkout scope, terminal labels, paused-device recovery and forge availability were resolved.
- Measured the renderer in Chromium at 390px, 960px and 1260px across populated, quiet, plain-folder, missing and offline fixtures. At 390px the main action aligns with the card edge, there is no horizontal overflow, and the row plates have a 5px inset on both sides. The visible heading and row icon start 14px and 15px from the card edge. The shared hover plate appeared on the desktop row.
- Offline retains place identity and recovery without cached activity. Threads with a daemon-only working directory override use their recorded checkout. The Electron production build and the full monorepo suite were outside these checks.
