# Default paths for new Space folders

Feature task `CLO-1160`. [Delivery plan](../plan.md).

Automatic placement in `apps/daemon/src/backend/worker/spaceFolders.ts` checks saved paths and discovers matching copies before allocating a new root. Allocation currently resolves name collisions in the daemon's projects directory with a numeric suffix. Restore and attach use the folder's existing or selected path.

Add from Git opens the shared clone form from `SpaceFoldersEditor.tsx` and previews an absolute path on the selected daemon. Its existing endpoint treats an explicit empty folder as the destination itself and always treats the daemon's default projects directory as a parent.

The device needs one stable parent per Space identity. A reservation must distinguish colliding names without replacing a directory already on disk. The clone preview needs to use that same parent and preserve explicit destinations and compatibility with older devices.

Verification uses the worker placement fixture, the clone preview API and the shared clone form tests. The screenshots supplied by the user show an existing binding.
