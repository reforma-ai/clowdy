---
name: feature-sliced-design
description: Organize Clowdy code around product responsibilities when adding or splitting a screen, Electron main domain, daemon feature, or oversized module.
---

# Feature slices in Clowdy

This skill is mirrored under `.agents/skills` and `.claude/skills` for Codex and Claude. Keep both copies identical when editing.

A slice is a named job: a screen, pane, domain, or operation. Prefer names that describe that job over role buckets such as `helpers`, `utils`, or `components`. The existing tree is evidence, not a template to copy blindly.

## Choose a boundary

- Keep a screen or domain's implementation together. Its parent composes the live children; avoid a barrel whose only purpose is forwarding imports.
- Split a large orchestrator into named responsibilities when their ownership and dependencies are clear. Keep lifecycle and ordering visible at the composition root. Do not add a pass-through module for a single call.
- Move code shared by multiple existing consumers to their nearest common owner. Keep single-consumer code with its consumer until a second use exists.
- Prefer explicit contracts over a sibling reaching into another slice's internals. Merge inseparable slices, move genuinely shared logic down, or wire them at their parent before adding a cross-import.
- Do not create empty layers, placeholder folders, or a repository-wide `features/`, `entities/`, `widgets/`, or `shared/` hierarchy.
- Preserve the security and lifecycle boundaries of the existing application when moving code. A folder is not an isolation boundary.

## Clowdy boundaries

- `apps/desktop/src/main` owns Electron windows, native integration, browser views and daemon connection; compose related responsibilities there. `preload` exposes the narrow bridge and `shared` holds its contract.
- `apps/desktop/src/renderer` owns React screens and their state. Place screen-specific UI alongside its screen; reuse existing shared components for common UI.
- `apps/daemon` owns persistent state, agent runs and services. Keep HTTP or WebSocket handlers thin and place rules with the responsible domain.
- `packages/protocol` carries daemon and desktop contracts. Packages do not import applications.

For placement decisions read [references/placement.md](references/placement.md). For sibling dependencies read [references/cross-imports.md](references/cross-imports.md). For assets read [references/assets.md](references/assets.md).
