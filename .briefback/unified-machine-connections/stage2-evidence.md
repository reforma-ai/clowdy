# Stage 2 evidence

Task: CLO-684, parent CLO-682

Candidate: `e927b96cf2e1e66bdb05026bf3fdd961e5843210` plus the uncommitted Stage 2 paths below, macOS, Bun 1.4.4. Parent owns integration and commit. No app restart, full monorepo suite, Direct removal, chat routing change, plan edit or commit was performed.

## Behavior

Desktop retains the private loopback URL and separately discovers the local backend's opt-in HTTPS `networkUrl`. Discovery accepts only a credential-free HTTPS origin; a malformed advertisement leaves private discovery intact and remote enrollment unavailable. Local process identity and member credentials are still verified through the private endpoint before the advertisement is used. This is advertisement validation, not proof of remote reachability or trust. Remote workers retain their existing certificate and hostname verification.

Machines sections identify the backend, local/hosted context, signed-in account and account ID. Machine rows distinguish personal and organization sharing, keeping existing ownership-only actions. Unreachable and signed-out connections remain visible with recovery guidance. Local remote enrollment is available only with an advertised TLS origin; the generated remote command uses that origin, while Add this computer still redeems through loopback. No machine bearer credential is exposed. Pairing codes remain the existing single-use, expiring enrollment mechanism.

Directory caches and pending responses are isolated by backend and account identity. Changing the signed-in account clears the prior directory and rejects a late answer from that account. Pairing state remounts for backend/account/address changes.

## Changed paths

- `apps/desktop/src/shared/backends.ts`
- `apps/desktop/src/main/backends/localBackend.ts`
- `apps/desktop/src/main/backends/localBackend.test.ts`
- `apps/desktop/src/main/backends/service.ts`
- `apps/desktop/src/main/backends/service.test.ts`
- `apps/desktop/src/renderer/features/backends/MachinesPage.tsx`
- `apps/desktop/src/renderer/features/backends/MachinesPage.test.tsx`
- `apps/desktop/src/renderer/features/backends/PairMachine.tsx`
- `apps/desktop/src/renderer/features/backends/MachineRow.tsx`
- `apps/desktop/src/renderer/features/backends/backendActions.ts`
- `apps/desktop/src/renderer/features/backends/backendActions.test.ts`
- `apps/desktop/src/renderer/features/backends/backendsStore.ts`
- `apps/desktop/src/renderer/features/backends/backendsStore.test.ts`
- `.briefback/unified-machine-connections/stage2-evidence.md`

## Checks before independent review

All commands below exited 0 unless stated otherwise.

- From `apps/desktop`: `bun run test src/main/backends/localBackend.test.ts src/main/backends/service.test.ts src/renderer/features/backends/MachinesPage.test.tsx src/renderer/features/backends/backendsStore.test.ts src/renderer/features/backends/backendActions.test.ts` — 126 tests passed in five files. Existing fixture suites cover enrollment, failed pairing, owner controls, offline state and pending revocation. Added cases extend these existing suites for safe advertisement discovery, correct remote/local enrollment addresses and two-backend cache isolation during account switching. No standalone duplicate suite was added.
- `bun test apps/daemon/test/backend-machines.test.ts apps/daemon/test/backend-access.test.ts --timeout 20000` — 17 passed, 178 assertions. Existing disposable tests cover two backend identities, multiple accounts, personal/team visibility, grants, denied takeover, credential rotation/revocation and verified TLS. No daemon source changed.
- From `apps/desktop`: initial `bun run typecheck` exited 1 on missing `mermaid`, as recorded in Stage 1. Root `bun install --frozen-lockfile` exited 0 and installed 107 packages without changing the lockfile. Repeated desktop `bun run typecheck` exited 0, including scripts.
- Focused Biome checks and `git diff --check` passed before review; final checks are recorded below.

## Gaps

No running Desktop restart, physical second machine, public CA deployment, DNS/firewall setup, packaged build, Windows or visual Electron capture was tested. Network configuration remains the explicit Stage 1 file configuration, applied at backend process startup; this stage supplies onboarding instructions rather than a live settings editor. Backend identity, account membership, organization sharing, Space grants and revocation remain enforced by existing contracts. Revoked machines disappear from the backend directory rather than being retained as historical rows. Parent must commit and update plan completion after integration.

## Independent review

A separate Briefback reviewer traced the scoped diff and its callers, fixed in-scope defects and verified the resulting candidate. No broader refactor was warranted.

Review fixes:

- Reject completion of an asynchronous pairing-code request after the connection account/backend changed, before redeeming the code through the worker
- Invalidate directory read generations on context removal/change, including account A → B → A transitions
- Supply a copyable complete network.json example, distinguish backend process restart from Desktop Retry, and explain explicit private CA trust via the worker CLI's --ca option
- Describe existing enrollment at backend scope because worker memberships identify backend and machine, without an account field; backend authorization remains authoritative for ownership and grants

Final reviewer checks on all Stage 2 source/test changes, all exit 0:

- From apps/desktop: `bun run test src/main/backends/localBackend.test.ts src/main/backends/service.test.ts src/renderer/features/backends/MachinesPage.test.tsx src/renderer/features/backends/backendsStore.test.ts src/renderer/features/backends/backendActions.test.ts` — 127 passed across five files, including main service advertisement propagation
- From apps/desktop: `bun run typecheck` — main/renderer and scripts passed
- Scoped `bunx biome check` across all 13 changed desktop files — passed; implementer reran the explicit 13-file list after review and confirmed exit 0
- `git diff --check` — passed

No unresolved product decision was required for this stage. An interactive network settings editor, physical-machine transport/reachability and packaged platform checks remain outside this candidate's evidence. The supplied plan was not modified; task remains in Review for parent integration and commit.
