# Use Clowdy with local Spaces before signing in

Feature: CLO-1065

Research: [Local Spaces before sign-in](research/index.md).

## Decisions

- Offer a secondary action at desktop sign-in and explain which features require an account.
- Remember the local workspace choice on this device. Continue to permit ordinary local project and agent work while signed out. Existing account and web flows retain their credentials and checks.
- Sign in from Settings when ready. Connection from Space settings is explicit and uses the existing organization selection and project link. This keeps project IDs, folders and chats on the same device.

## Desktop local startup (CLO-1066)

- [x] Continue without an account, reload into the workspace, and create an unlinked project through Add Space.
- [x] Verify the signed-out screen at regular and narrow widths and keep the existing account-backed creation checks passing.

## Connect an existing Space (CLO-1067)

- [x] Make the sign-in and connection actions reachable from the local Space's settings.
- [x] Verify that sign-in alone does not publish the Space and that connecting it keeps the original project, folders, and chats.

## Verification

- Desktop fixture in hidden Electron. Inspected the signed-out screen at 1280×800 in light mode and 390×600 in dark mode. Went through Add Space and verified its new folder, absence of a backend link, and the Sign in action in Space settings.
- Six focused app suites passed with 124 tests, including local choice persistence, existing project detection, organization selection and link identity. App typecheck, changed-file Biome checks, and translation compilation passed.
- The link flow used a fixture backend. No production account or packaged installer was used.
