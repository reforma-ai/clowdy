# Stage 2 ordinary workspace actions

2026-12-11, macOS, Bun 1.4.4. Started from pushed `5de08170b` on `clowdy/dev`. Concurrent parent commits advanced HEAD to `ccf0eedbdaee2a6bbc7f6bdfed805a86b649098f` during checks. This slice is uncommitted; no task status, desktop files, plan, Git history or running application was changed by this thread. Parent independent review and commit remain required.

## Changed paths

- `packages/protocol/src/backendWorkspace.ts`
- `packages/protocol/src/backendWorkspace.test.ts`
- `apps/daemon/src/daemon.ts`
- `apps/daemon/src/http/routes.ts`
- `apps/daemon/src/backend/workspace/commands.ts`
- `apps/daemon/test/backend-workspace-actions.test.ts`
- `apps/daemon/test/backend-workspace-operations.test.ts`
- this evidence file

## New operation table

| Operation | Native target | Method | Query | Body |
| --- | --- | --- | --- | --- |
| workspace-command | `/v1/commands` | POST | none | native discriminated command schema, finite types below |
| projects-info | `/v1/projects/info` | GET | optional `project`, bounded native ID | none |
| chat-workspace | `/v1/chats/:id/workspace` | GET | none | none |
| agent-inventory | `/v1/agents` | GET | none | none |
| agent-models | `/v1/agents/:id/models` | GET | none, including no `probe` | none |

Existing operations stay as recorded in the workspace reads and terminal evidence. Root snapshot already supplies branch prefix, worktree start preference, delegation settings, thread limits and workflow concurrency, so no additional settings endpoint is needed for those boot reads. Native agent inventory retains its existing cached account/usage refresh behavior; custom ACP model probing is not admitted.

## Exact admitted command table

Every row uses POST `/v1/commands`, without query parameters. Bodies must pass the existing `commandSchema` and its selected variant's strict top-level schema; native nested validation and canonicalization remain in force. Types absent from this table are refused.

| Domain | Types |
| --- | --- |
| Project | `project.add`, `project.update`, `project.reorder` |
| Worktree | `workspace.open`, `workspace.create`, `workspace.setComparisonBase` |
| Chat | `chat.create`, `chat.rename`, `chat.setMode`, `chat.setModel`, `chat.setArchived`, `chat.delete`, `chat.send`, `chat.edit`, `chat.fork`, `chat.removeQueued`, `chat.moveQueued`, `chat.sendQueued` |
| Local task | `task.create`, `task.update`, `task.delete`, `task.archive`, `task.unarchive`, `task.comment.add`, `task.comment.edit`, `task.comment.delete` |
| Run | `run.cancel`, `run.cancelQuestion`, `run.setArchived`, `run.stopAgents`, `run.stopBackground`, `run.answer` |

Even for these types, the fields `backend`, `aiMember`, `annotationDraft`, `annotations`, `annotationRevision`, `browserContext`, `handoffs`, `handoffDoc`, `assigneeUserId`, `attachmentIds` and `reply` are refused when present. Chat deletion with `removeWorkspace: true` is refused. Project folder setup configuration, destructive worktree removal, project deletion, task start/location/label/attachment operations, privileged approval decisions, machine settings, agent installation/sign-in, membership, credentials, browser and forwarding APIs remain excluded.

No general command relay or caller-selected destination was added. Commands get the existing 1 MiB bounded JSON upload, schema validation on backend and worker, and native validation again. The command operation uses the existing slow-operation deadline (75 seconds until native headers; backend adds 5 seconds). Timeouts or cancellation never cause an automatic retry. A native command already dispatched can finish after cancellation; existing native request IDs provide deduplication when a user explicitly retries.

## Authority and compatibility

The backend still authenticates and authorizes each machine session. The worker adds a private native request marker after the transport's header filtering; the native route uses that marker to check local command scope before executing. Project IDs, task and parent IDs, chat IDs and run IDs resolve to their native project; projects linked to any collaboration backend and routed backend chats/runs are refused with 403. The request cannot supply backend authentication or turn the enrolling account into its actor. Missing native objects retain native not-found results.

This is deliberately a local workspace core. Backend-linked actions need an actor-aware dispatch contract before they can be admitted. Privileged consent needs a separately reviewed actor policy binding the authenticated member to the exact approval and allowed decision. Neither requirement is replaced with machine trust.

New operations use the existing negotiated operation intersection. Older workers keep their base set and refuse the command operation before dispatch. Session expiry, grant/credential revocation, bounded slots, cancellation and disconnect handling are unchanged.

## Checks and observations

- Protocol workspace tests: 151 passed, exit 0 (`bun run test -- src/backendWorkspace.test.ts` in `packages/protocol`)
- Protocol typecheck: exit 0 (`bun run typecheck`)
- Desktop compatibility typecheck: exit 0 (`bun run typecheck` in `apps/desktop`), without desktop edits by this thread
- Focused daemon gate: 95 passed, 830 assertions, exit 0 across `backend-workspace-actions`, `backend-workspace-operations`, `backend-workspace-sessions`, `backend-workspace-terminals`, `backend-auth`, `commands`, `backend-machine-workspace`, `backend-upgrade`, with `--timeout 30000` under the shared tests lock
- Scoped Biome on changed source/tests: exit 0; `git diff --check`: exit 0
- Daemon typecheck: exit 1 with 18 existing errors in `browser-electron.test.ts`, `interactive-execution-diagnostics.test.ts` and imported desktop HTTP filesystem/transport/requestScheduler files; no diagnostic in changed paths

The disposable backend, enrolled worker and native daemon exercised local project add/update; chat create/rename/archive/delete; task create/update/comment/archive with explicit cancel/unarchive/delete. Repeating each command natively with the same request ID returned the same status and body, proving the remote result shares native idempotency. Projects info, chat workspace and task detail reads matched native JSON/status. Missing chat send/edit/fork and missing run cancel retained native not-found errors and request IDs. A backend-linked project update was refused with 403; privileged run consent was refused with 400. Protocol cases cover backend linking, installer, assignment, attachment, browser draft, privileged settings, destructive workspace deletion and extra query refusal.

The closest existing integration suite was `backend-workspace-operations.test.ts`; it covers file/read operations. The separate actions suite keeps native command identity, mutation fixtures and backend-scope refusals distinct. Existing mixed-version coverage is extended in its original suite.

## Remaining acceptance and desktop boot gaps

Successful agent turns, edit/fork, question answers, queue operations and run controls have not been exercised through this session with a scripted engine. No live provider was invoked. Agent/model inventory round trips are policy-tested only. Worktree create/open and the additional older-worker command refusal check passed in the final focused rerun (12 tests, 188 assertions, exit 0 across the actions and operations files).

Desktop selection/main composition and renderer boot are concurrent parent work, not verified here in a live app. Root snapshot and the new reads provide the ordinary workspace bootstrap data; ancillary renderer calls (skills, browser settings, power/database, attribution/retention preferences, backend worker membership and credentials) are still outside this session. The UI must gate unsupported operations using negotiated capabilities and keep device-local settings on their proper transport. No preview/attachment expansion, general Git writes, live host, full suite, app restart, commit or PR was performed.

## Final tested source hashes (SHA-256)

```text
6e6df1a322357c1490a2030436f238b80136f04653c04067af24e9f00ea36578  packages/protocol/src/backendWorkspace.ts
193b1f51621b7b2914fe8ef1ec720bcde7a79b2ff2ab0cecef671eca4d62a41e  packages/protocol/src/backendWorkspace.test.ts
119a55184602e03455ee1374bf0df688fc164412ba6d7f5c72726663e135738f  apps/daemon/src/daemon.ts
c23f5c5c557d4e758b0c627221caaa572962b252f4955b75d14b2948050d3d55  apps/daemon/src/http/routes.ts
d7bb8b1f29859442c78b619d4c9210f1be843def5f81ab7418a644dcc5706f69  apps/daemon/src/backend/workspace/commands.ts
91a40b807b3d961e47e8f4f3f0faeeb900a20a074caf6a6cb8d59b152b4ed57a  apps/daemon/test/backend-workspace-actions.test.ts
339b73775a1b4980593b08864488d680590fd089685207ae2b482c4d40861b86  apps/daemon/test/backend-workspace-operations.test.ts
```

Self-reviewed admission, native scope checks and diff; independent review belongs to the parent. No review-complete claim is made.
