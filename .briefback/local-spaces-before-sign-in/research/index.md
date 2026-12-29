# Local Spaces before sign-in

The desktop sign-in gate in `packages/app/src/features/backends/DesktopAuthGate.tsx` hides the workspace when no account is connected. Offline accounts with a saved identity already open the workspace. The web app has its own sign-in.

The desktop's machine daemon stores projects, folders, chats, runs, and worktrees. Its `project.add` command accepts a project without a backend link. The desktop's `RootStore.addProject` currently provisions a remote Space first whenever its backend bridge is available. The machine daemon can create an unlinked project once the desktop permits this path. Tasks and shared memory require a linked Space. Agent providers still use their own setup and credentials.

`SpaceBackendSection.tsx` already offers to connect an unlinked project after sign-in. It chooses an organization, provisions a backend Space, and links the original project ID through `backendActions.ts`. Chats and files stay on the machine. Signing in may independently set up the account's Personal Space. Existing local projects remain separate until connected.

Verify boot with the signed-out renderer fixture, persistence on reload, project creation through the normal path, and explicit connection of the original project. Use focused gate, store, and Space settings tests. Real account credentials are unnecessary for these checks.
