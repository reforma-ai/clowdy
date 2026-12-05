# Placement

Inspect the destination before adding a folder. Group by a concrete user-facing feature or domain, not by a technical role alone.

- Electron window and native integrations: `apps/desktop/src/main`; preload bridge: `apps/desktop/src/preload`; shared IPC types: `apps/desktop/src/shared`.
- Renderer screens and local state: `apps/desktop/src/renderer`. Screen-only state stays with the screen unless multiple consumers need it.
- Daemon routes and services: `apps/daemon/src`, with behavior in the owning domain and transport parsing at its boundary.
- Cross-process contracts: `packages/protocol`. Reusable UI primitives: `packages/components`; shared icons: `packages/icons`; tokens and fonts: `packages/styles`.

Do not add a new shared package for a single consumer. Packages must not depend on application code.
