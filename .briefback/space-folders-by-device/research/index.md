# Space folder setup by device

Feature task `CLO-950`. [Delivery plan](../plan.md).

## Current behavior

The Space catalog stores the portable folder name and repository source. Each worker stores a separate binding from the backend, Space, and folder IDs to a path. The local project also records the effective path used by chats. Existing projects can have a working path before their worker binding is recorded. A managed clone can survive as a different binding for the same folder. Opening both lists separately showed these two records as two folders.

A discovery result distinguishes a binding whose directory exists from an unconfirmed candidate. Repository discovery reads Git metadata on the selected daemon. The shared renderer now uses reliable identity and unique legacy matches to pair rows for display. Changing a binding requires an explicit user action, which the daemon revalidates.

## Device operations

`packages/app/src/shell/BrowseFolderDialog.tsx` already browses a selected daemon. Desktop setup uses its enrolled transport for repository previews, cloning, and for the two dedicated folder setup routes. The desktop relay sends those routes through a fresh backend authorization, including when a direct SSH route is available. The worker verifies both the backend and the caller's granted Spaces. Older workers can refuse the two operations without attempting a clone.

`apps/daemon/src/backend/worker/spaceFolders.ts` validates the canonical path and source identity before attachment. An explicit legacy relink carries the prior project path and preserves the native folder ID. Duplicate destinations and ambiguous old bindings refuse before modifying the project. In `packages/app/src/features/agents/Screen.tsx`, retry uses the Cloud folder ID and the native folder ID returned by provisioning, preserving the same draft.

## Verification

Use the shared editor fixture for local editing and cloned or missing folders, a real temporary daemon for attachment and canonical symlink paths, and the enrolled transport and chat fixtures for authorization, remote Locate, and retry. The live window and the user's actual device were outside this verification.
