# Stage 1 verification

Tested on macOS with Bun 1.4.4 and real temporary Git repositories, at base revision `83ddf5f5248f2c852e25893ad2c235c88429f99b` plus the uncommitted files below. No commit was created. The pre-existing `bun.lock` change was left untouched.

- `bun test ./test/git-switch.test.ts --timeout 20000` from `apps/daemon`: exit 0, 49 passed, 0 failed, 441 assertions
- Scoped `bunx biome check` on the six implementation/test paths: exit 0
- `bun run --cwd packages/protocol typecheck`: exit 0
- `bun run --cwd apps/daemon typecheck`: exit 1, only existing Bun process typing errors in `test/browser-electron.test.ts`, lines 131–146
- `git diff --check`: exit 0

The existing switch suite covers guards, linked worktrees, serialization, hooks and failed switches. Added cases cover both dirty choices with staged/unstaged/untracked data and preservation of ordinary stashes; occupied-stash refusal, service recreation, linked-worktree visibility and stale deletion; carry conflict recovery; and long branch names with shared encoded prefixes. These are distinct outcomes absent from the closest existing clean-switch/refusal tests.

Independent review fixed native cleanup races, output truncation, branch-key collisions, and missing guard rechecks after saving. Parent review then found an extra asynchronous change-count read after the final run check. The guard now returns its count; saves and restores (including carry) recheck the guard immediately before the native mutation. Added real Git regressions cover three dirty detached policies, named dirty/no-policy refusal, a run starting during the final save filesystem check, and a run starting in the checkout hook before carry. The final combined switch suite above ran after these fixes. The original slow-fsmonitor run guard test also passes. The remaining scheduling gap is documented in stage1-contract.md.

Not checked: desktop flows (Stage 2), Windows, a whole-daemon OS process restart or an actual process kill at every capture step. Restart persistence was exercised through service recreation; automatic promotion of an interrupted private capture was reviewed but not fault-injected. An interrupted private directory without a native stash ref requires manual recovery and returns `stash_recovery_required`. The full workspace suite was not run.

SHA-256 hashes of tested files:

- `apps/daemon/src/git/stash.ts`: `a840bf8b9ee15cc4994126af48ef1c402de851f0c5260708c18a5fadeeedfb32`
- `apps/daemon/src/git/switch.ts`: `6ab27b71c2d27bc4ebaaef4aa30180329d30ac0e2e1020bb919540637bceab58`
- `apps/daemon/src/http/routes.ts`: `ccf5f617d075eb39dfc43ea5646b17aee2b4d0838bf8bfe6e8ea557b3172b838`
- `apps/daemon/test/git-switch.test.ts`: `880b47b15509f9ceb0039e920c984d60f38a3e607d0d8d3291775b455b78131f`
- `packages/protocol/src/git.ts`: `ed79f91aab8665e6bbfbe81110c890b9a3ade9017067d7ad5af26ce214d439b6`
- `packages/protocol/src/api.ts`: `23dbf41b6dc2b3a25bbc78eea167b62303552e9baf881961e71834d2b47d4abd`
