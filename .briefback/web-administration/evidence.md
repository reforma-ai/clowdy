# CLO-747 evidence

Base revision: f392ea7d6feb21cbebefff5dc5d56abead449bdc with uncommitted owned paths listed in plan.md. Other concurrent changes were left alone.

Source inspected in /Users/bionic/WORK/Reforma/reforma: apps/in/src/shell/Sidebar.tsx and Sidebar.module.css; Layout.tsx and Layout.module.css; PageTitle.module.css; common/MemberAvatar.tsx; packages/components/src/Avatar. Sidebar grouping, footer Card/Menu composition, 260px bordered sidebar and 64px content inset are adapted from IN. Avatar source is copied with package/token prefixes changed. No Reforma files modified.

Checks: web tests 73 passed (10 files), web typecheck and lint exit 0. Final web build after Avatar restoration exit 0 (2652 modules). Components typecheck and Avatar Biome check exit 0. ./clowdy licenses exit 0, generated file unchanged. Frozen install exit 0, no lockfile change. Build warns about the existing large JS chunk.

Independent review found sidebar logout errors would be hidden. Fixed by navigating to account before invoking the existing logout action; regression asserts account content and one sign-out callback. No auth behavior changed.

Disposable Playwright Chromium fixtures intercept /auth requests, use synthetic account/organization/Space data, and perform no backend mutations. Capture script: capture.cjs (runtime dependency path is local-machine-specific). Screenshots at 1440x1000: screenshots/{empty,admin,member,spaces,people,policy,profiles,account}-1440.png; narrow screenshot at 390x844: screenshots/narrow-390.png. Inspected desktop admin/member, empty, people, policy, profiles, account and narrow captures. Initial people/profile fixture-shape errors were fixed in the capture script; these were fixture errors, not production changes.

Clowdy computer CLI reported “Browser tab inventory is unavailable”. Local Playwright provides Clowdy captures, but no authenticated Reforma IN reference screenshot has been obtained. Identical-viewport comparison is outstanding. Real backend mutation flows and Docker acceptance are not checked in this UI slice. No app restart, deployment or commit performed.
