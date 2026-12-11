# Web administration shell

Task: CLO-747

Goal: port the actual Reforma IN shell and account controls into Clowdy while preserving organization, Space, people, policy, profile and account behavior.

Decisions: retain query navigation and all authorization checks; reuse shared Lists, Card, Menu and Popover; restore the actual Reforma Avatar primitive with package/token names changed. No backend or auth changes. No commit, restart or deployment; parent integrates.

## Stage 1 — Shell and account controls

- [x] Inspect actual IN Sidebar, Layout, PageTitle and MemberAvatar read-only (CodeGraph first)
- [x] Port sidebar border, width, navigation icons/group, bottom account menu and content padding/header
- [x] Preserve narrow page selector and expose account menu on narrow layouts
- [x] Make no-organizations state explain invitation and retain capability-gated creation
- [x] Add account-menu regression coverage; run web checks and affected component checks
- [ ] Compare actual IN screenshot at identical viewport (reference browser unavailable)

Owned paths: apps/web/src/administration/Administration.tsx, Administration.module.css, Administration.test.tsx; apps/web/src/App.tsx; apps/web/package.json; packages/components/src/Avatar; this evidence folder.

Done when: source port is reviewed, focused checks pass, and screenshots cover desktop/narrow fixtures and IN comparison.

Commits: none, explicitly prohibited. Implementation remains uncommitted for parent review.
