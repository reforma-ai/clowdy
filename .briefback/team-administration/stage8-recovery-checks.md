# Packaged recovery verification

Passed, December 8, 2026. Tested current worktree candidate
`da46e99021434d2d7911fb11e4e71b2259a9370b` (merge of reviewed `ce4a12da9` with
functional evidence branch). Current Linux arm64 package:
`/tmp/clo674-final-build/clowdy-server-8.0.1-linux-arm64.tar.gz`, SHA-256
`3e2ceae669fe3418ebffab1f6c8465a9e472de7866dc0bed3b45363a3c84765e`.

No repository edits, production defect, commits or real data actions.

## Environment and reproducible fixture

`bash apps/daemon/server/test-host/host.sh up clo674-recovery 22675` exited 0:
Ubuntu 24.04 Docker aarch64, systemd user services, fresh synthetic clowdy account.
This was a separate disposable container from the parent's `clo674-package`.

Unpacked current package to `/tmp/clo674-recovery-fixtures`. Made two synthetic
package folders:

- `old`: identical package except VERSION `7.0.0` and backend entry replaced with
  `/tmp/clo674-evidence/backend-v12.js`, the actual old schema12 source bundled
  earlier from `d798b4e30`. This is a fixture, not an historical complete release.
- `failing`: identical current package except VERSION `8.0.2`, and a wrapper
  backend entry sets `CLOWDY_BACKEND_HOST='203.0.113.7'` before importing current
  `backend-real.js`. That backend opens and migrates its database, then refuses
  the nonloopback address without TLS. It never connects to the address.

Copied fixture folders to `/tmp/pkgs` in this container using `docker cp` (exit 0).
`docker cp /tmp/clo674-recovery-fixtures/run.sh clo674-recovery:/tmp/run.sh`
exited 0. Ran:

`bash apps/daemon/server/test-host/host.sh ssh clo674-recovery 22675 'bash /tmp/run.sh'`

Overall exit 0. Script asserts each command's own exit code against the expected
one. It installs backend-only old fixture with `--fresh-only`, creates a synthetic
user via packaged administrator CLI and a Space/task through native HTTP endpoints
using the package's disposable bootstrap member credential. Each database check
opens readonly and asserts schema plus original user/task preservation.

## Observations

- Old fixture installation: exit 0, healthy systemd backend, schema12.
- Current failing fixture `install.sh --update-only`: exit **4**, as expected.
  It took the pre-upgrade schema12 copy, switched, migrated to 13, failed health,
  preserved `backups/failed-upgrade-20261208T210035Z-to-8.0.2.db`, restored compatible
  schema12 data and release 7.0.0, and restarted the old backend healthy.
  Readonly assertions verified the preserved failure copy is schema13 with the
  original user/task, and the restored live database is schema12 with those rows.
- Unmodified current package `install.sh --update-only`: exit 0, healthy schema13;
  original data preserved.
- Plain installed `clowdy-server rollback`: exit **1**, explicitly refused the
  incompatible schema downgrade. Subsequent readonly check confirmed live schema13.
- `clowdy-server rollback --restore-backup`: exit 0; old service healthy on schema12,
  original data preserved; readonly check confirmed schema13 original data in
  `before-rollback-20261208T210036Z-from-8.0.1.db`.
- Extra post-upgrade write check:
  copied and ran `/tmp/clo674-recovery-fixtures/post-write.sh` over the same host SSH
  command. Overall exit 0. Upgraded successfully again; created synthetic account
  `Only after schema13` through the current packaged CLI; explicit restore rollback
  exited 0. Asserted that account is absent from restored schema12 and present in
  schema13 `before-rollback-20261208T210055Z-from-8.0.1.db`. This proves preservation
  of a write made after upgrading, rather than merely checking backup existence.

Scripts: `/tmp/clo674-recovery-fixtures/run.sh`, `post-write.sh`.
Sanitized result log: `/tmp/clo674-recovery-sanitized.log`.
Additional log: `/tmp/clo674-post-write.log` (no credentials printed).
No databases, credential files or CA keys need to be archived.

## Limits and cleanup

This verifies the actual current package installer/control scripts and actual
schema12/current backend binaries on a real disposable systemd host. The old
fixture uses current installer/runtime/assets with an old backend entry; it is not
verification of a historical old installer. Failure is intentional configuration
refusal after successful schema upgrade, not simulated disk-full, SIGKILL or lost
filesystem. It covers backend-only roles; combined-role source tests remain the
other evidence. No unaffected v9–v11 upgrade cases were repeated.

The dedicated host is removed with
`bash apps/daemon/server/test-host/host.sh down clo674-recovery`.
No long-running local tunnel or extra local background process was created.

Cleanup command exited 0; clo674-recovery was removed, stopping its services and processes.
