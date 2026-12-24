# Server updates and Dev releases

This research supports `CLO-882`. The desktop currently controls SSH updates by inspecting the installed host and sending it a package. Cloud exposes the automatic-update preference on the daemon workspace API. The server already knows how to verify announcements and install a release, but its periodic check is coupled to installation and the preference.

- `apps/daemon/server/auto-update-download.ts` discovers signed Stable announcements and verifies the selected architecture package. Extract discovery so a manual check downloads only metadata.
- `apps/daemon/server/clowdy-server.sh` and `apps/daemon/server/ctl.ts` own the install lock, idle admission, backup, restart and rollback. A manual discovery request must not invoke the periodic check, which may install a release.
- `apps/daemon/src/http/routes.ts` and `packages/protocol/src/backendWorkspace.ts` expose the owner-only preference through the same daemon over Cloud. Reuse that authorization boundary for check and apply.
- `.github/workflows/release-ota.yml` and `apps/desktop/scripts/publish-ota.ts` publish Stable OTA and Linux archives. `.github/workflows/deploy-alpha-backend.yml` already uses `next` for a private backend deployment with a separate version sequence. It has no end-user release feed.
- `apps/desktop/src/main/ota.ts` checks shell compatibility and restores a previous bundle after a failed first start. `apps/desktop/src/main/releaseConfig.ts` points packaged clients to one feed today. Bundle IDs currently count first-parent commits, which do not give a shared order across `main` and `next`.
- `apps/desktop/src/main/remote/install.ts` and `devPackage.ts` implement the source-build fallback. `packages/app/src/features/backends/ServerAutoUpdateMenu.tsx` and `RemoteMachineSshRow.tsx` contain the controls to unify.

GitHub schedules run on the default branch. The daily workflow must explicitly check out `next` and publish the checked-out revision, since the event SHA identifies the default branch. [GitHub schedule event](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)

The repository metadata reports public visibility. The release workflow and credentials have not been run or changed during research.
