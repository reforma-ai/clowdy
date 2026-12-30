# Reset a Space folder location

Feature task `CLO-1166`. [Delivery plan](../plan.md).

The worker in `apps/daemon/src/backend/worker/spaceFolders.ts` discovers repositories by identity. A default empty placeholder marked `placed` is eligible for replacement when discovery finds a usable checkout. An explicitly attached path stays in place. Reset must therefore use the explicit binding behavior even when its target is empty.

`spaceProjectsDirectory` owns the device-specific Space directory. `WorkerSpaceFolders.connect` keeps the native folder ID and uses the same project update guard as other path changes. `folderSetupState` offers the usual Clone action for a pinned empty folder with a Git URL. The selected device owns the filesystem and the binding. Shared repository configuration stays on the collaboration backend.

Use temporary Git checkouts to verify the source, destination, and subsequent discovery. Use the shared Edit folder fixture for staging and remote routing.
