# Space folder setup by device

Feature task `CLO-950`.

Show a Space's folders as one list in **Edit folders** and **Space settings**, with the selected device visible. Every row shows the effective path on that device, a discovered candidate, or a proposed clone target. Link and relink by stable Cloud folder identity without creating a duplicate catalog entry.

[Research and verification map](research/index.md).

## Decisions

- Keep Add folders and Clone repository as Space-level operations. Connect, Locate and Clone on a row apply to that folder on the selected device.
- Preserve the current working folder when the local project and a recorded mapping disagree. An explicit Locate can change the path, including for a linked folder. Folder names alone can help present a matched legacy row, but must never approve a binding.
- Offer explicitly confirmed discovery candidates and clone destinations. Use the selected daemon's configured projects directory and folder browser. Offer cloning only for folders with a Git source.
- Device setup uses the existing signed-in account, enrolled-device authority, and Git tooling. Directory paths and credentials stay on the target device and in its authorized client view. Leave the draft in place until provisioning succeeds.

## Stage 1 — Unify local setup and editing

Task `CLO-951`. Work in this chat's `kachurun/devices` checkout.

- [x] Fold catalog rows and local folder editing into the shared folder list. Keep Main, current paths, and ordinary local folder actions.
- [x] Provide row-level Locate, Connect, and Clone with clear destinations and failures. Display each matched cloud folder once, including when the local project uses an older path or has no saved mapping.
- [x] Verify legacy project paths, new cloud-only Spaces, ambiguous discovery, relinking, and failed clone recovery.

Reuse `packages/app/src/features/settings/projects/SpaceFoldersEditor.tsx`, `packages/app/src/shell/FolderList.tsx` and `packages/app/src/features/spaceFolders/SpaceFolderSetup.ts`. Verify through the focused editor and folder setup suites.

## Stage 2 — Support owner setup on enrolled devices

Task `CLO-952`. Work in this chat's `kachurun/devices` checkout.

- [x] Route discovery and attachment for the chosen enrolled device through its owner-authorized transport. Recheck the authenticated scope on the worker. Keep local-only behavior available to existing callers.
- [x] Preserve project folder identity on relink and protect active use. Verify allowed ownership, denied callers, association with the selected Space, and subsequent execution.

Reuse `apps/daemon/src/http/backendWorker.ts`, `apps/daemon/src/backend/worker/spaceFolders.ts`, `apps/daemon/src/backend/worker/spaceEnsure.ts`, and the existing enrolled transport. Verify through the focused daemon route and worker tests.

Transport commit `3e16fb28a`. Focused daemon, protocol, renderer transport, and desktop relay suites passed. The final worker rerun passed 23 folder tests, 11 project tests, and four owner route checks.

## Stage 3 — Select the device and open setup from chat

Task `CLO-953`. Depends on `CLO-951` and `CLO-952`. Work in this chat's `kachurun/devices` checkout.

- [x] Show device selection in both entry points. Use the remote directory browser for Locate on an enrolled daemon.
- [x] Route device preparation errors from the composer to the relevant device and folder. Preserve the draft and retry the same target.
- [x] Verify local and enrolled device flows, check types and lint, and complete independent review.

Reuse `packages/app/src/shell/BrowseFolderDialog.tsx`, `packages/app/src/features/agents/Screen.tsx`, and `packages/app/src/stores/RootStore.ts`.

## Delivery

Keep verified commits on `kachurun/devices`. The integrated renderer run passed 98 tests across seven focused suites. App, desktop, daemon and protocol type checks passed, as did targeted lint. Independent review findings were addressed, including duplicate canonical roots, stale dialog scope, explicit candidate confirmation, and selection by the provisioned folder ID. The wider Cloud-only device sidebar check still fails at the same assertion on baseline `465b1277a`. The live app and the user's physical devices were not inspected.
