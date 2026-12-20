# Task retention and Cloud attachment storage

**Goal:** Keep completed workboards manageable and bound the amount of Cloud disk space consumed by task attachments.

**Tracking:** The coordinating run's task commands reach a retired Cloud address and fail with an empty HTTP 502. The user approved implementation in this worktree and deferred creating and linking the tracker tasks until access is restored.

**Decisions**

- Automatically archive Done and Canceled tasks 14 days after closing when the whole unarchived subtree qualifies. Give restored tasks a fresh archive window. Keep tasks with live work out of cleanup.
- Permanently delete tasks and their attachments 30 days after archiving. Space administrators can choose each interval independently or select Never. Existing Spaces keep their old archive until an administrator enables deletion after previewing the affected tasks and dates.
- Personal and shared Organizations receive 1 GiB of task attachment storage each. Every Space belonging to that Organization uses the same limit. Charge still-retained detached files and pending physical deletions. Preserve existing data above the cap and refuse new writes. Keep server disk reserve separate from the per-Organization cap.
- Cloud policy applies to server-side task attachments. Changing organization creation limits, chat file lifetimes, and deleting data on the live server are outside this delivery.

## Stage 1 — Backend retention, quota, and safe transfers

**Depends on:** None.

- [x] Complete
  - [x] Add Space-only revisioned settings and preview routes using the same eligibility as cleanup.
  - [x] Add bounded sweeps to the backend using shared archive and permanent-delete behavior. Give older archived data a grace period when deletion is enabled or shortened.
  - [x] Enforce Organization usage and a filesystem reserve in a serialized write, including uploads and moves between Organizations.
  - [x] Keep pending file deletions charged until cleanup succeeds and make cleanup retry safely.
  - [x] Expose aggregate usage to Organization members who can see the Space.
  - [x] Preserve attachments when a Personal or shared Space transfer is retried after a refused upload.

**Read:** `apps/daemon/src/backend/tasks.ts`, `apps/daemon/src/backend/server.ts`, `apps/daemon/src/backend/taskRetention.ts`, `apps/daemon/src/backend/attachmentQuota.ts`, `apps/daemon/src/backend/database.ts`, `packages/app/src/features/backends/backendActions.ts`.

**Done when:** A Space can preview and apply each policy, due tasks and files are removed safely, and concurrent uploads respect the Organization allowance and disk reserve. Transfer retries reuse the destination and previously accepted files.

**Verify:** Focused Bun backend tests for retention, SQLite and PostgreSQL quota enforcement, cleanup, migrations, and Vitest transfer tests.

**Commit** `542e9cb30` adds backend retention, quota, and resumable transfers. Six daemon suites passed with SQLite and a disposable loopback PostgreSQL 15.13 server (103 tests). The four focused renderer suites passed (53 tests). Daemon, app, and protocol typechecks and targeted Biome checks passed. The independent review covered destructive cleanup, quota accounting, and transfer retries. No live Cloud deployment was exercised.

## Stage 2 — Space settings and usage

**Depends on:** Stage 1 for the API.

- [x] Complete
  - [x] Show both task lifetimes in Space settings, preview destructive changes before saving, and display applicable attachment usage and limit.
  - [x] Document the behavior in the README and changelog.

**Read:** `packages/app/src/features/settings/projects/ProjectDetail.tsx`, `packages/app/src/features/settings/ArchiveRetentionRow.tsx`, `packages/app/src/features/backends/SpaceBackendSection.tsx`.

**Done when:** Space administrators can set or disable each period, and Space members can see applicable usage.

**Verify:** Focused renderer tests and TypeScript and Biome checks for affected packages.

**Commit** The settings and this record are committed together. After the final localized copy build, both retention UI suites passed (18 tests). App typechecking and targeted Biome passed. The UI was exercised through simulated interactions. Visual and deployed Cloud checks remain pending.
