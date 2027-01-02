# Mobile SSH keys and push-to-wake research

Snapshot 2027-01-01. Grounded in current codebase inspection.

## Existing architecture

- **Daemon stand-in agent (`apps/daemon/src/ssh/agents.ts`, `apps/daemon/src/ssh/channel.ts`)**: creates per-origin Unix sockets (`SSH_AUTH_SOCK`) for chats, terminals, and git writes. Routes `ssh-agent` wire frames over `/v1/ssh-agent/relay` (`clowdy.ssh-agent.v1`) to connected owner clients (`actor.owner === true`). Currently only asks the single most recently active connected signer (`#desktop()`) and drops keys once the WebSocket closes.
- **Protocol (`packages/protocol/src/sshAgent.ts`, `packages/protocol/src/sshRelay.ts`, `packages/protocol/src/workspaceCapabilities.ts`)**: `SSH_RELAY_VERSION = 1`, `SSH_APPROVAL_TIMEOUT_MS = 60_000` (daemon waits `SIGN_TIMEOUT_MS = 105_000`). `WORKSPACE_CONTRACT_REVISION = 8`. Older daemons validate `sshRelayDesktopMessageSchema` with `z.strictObject`, so new messages (`advertise`, `clientId` on `hello`) must be gated on `workspaceCapabilities.revision >= 9`.
- **Desktop key sharing (`apps/desktop/src/main/ssh/`)**: `SshKeySharing` manages relay channels, verifies `session-bind@openssh.com` and `USERAUTH_REQUEST` / `SSHSIG` (`request.ts`), resolves `known_hosts` names, persists rules (`store.ts`), and delegates signing to Secretive, 1Password, SSH agent, or `~/.ssh` files (`keySources.ts`). Currently enabled only on `darwin` (`apps/desktop/src/main/index.ts:977`).
- **Mobile native bridge (`apps/mobile/`)**: Capacitor app wrapping `@clowdy/app` via `createWebRoot` (`apps/mobile/src/App.tsx`). `ClowdyNativePlugin.swift` (iOS) and `ClowdyNativePlugin.kt` (Android) already provide native HTTP, WebSocket (with custom headers and `Sec-WebSocket-Protocol`), and Keychain / AndroidKeyStore secret storage.
- **Push pipeline (`apps/daemon/src/backend/push/`, `apps/daemon/src/backend/http/workerHub.ts`, `apps/mobile/src/native/mobilePush.ts`, `ClowdyMessagingService.java`)**: APNs HTTP/2 (`apns.ts`) and FCM HTTP v1 (`fcm.ts`) already deliver high-priority notifications from enrolled machines to registered mobile sessions (`push_registrations`) with zero extra push credentials or Apple/Google setup needed for a new `ssh-approval` push kind.
- **Shared UI (`packages/app/src/features/sshKeys/`, `packages/app/src/features/settings/SecurityPage.tsx`, `SettingsWindow.tsx`)**: `SshKeysSettings` and `SshApprovals` already exist and run off `SshKeysBridge` (`packages/app/src/bridge/sshKeys.ts`). Currently `SettingsWindow.tsx` excludes `security` on web/mobile (`WEB_EXCLUDED_SETTINGS_PAGES`), and `SecurityPage.tsx` checks `window.desktop?.platform !== 'darwin'`.

## Settled decisions (from user)

1. **Scope**: iOS + Android mobile hardware SSH keys with push-to-wake (reusing existing APNs/FCM pipeline with zero extra push config). Windows desktop is out of scope for this run.
2. **Key types**: Hardware-backed keys only (iOS Secure Enclave ECDSA P-256 + Android Keystore ECDSA P-256 preferring StrongBox, biometric-protected). Private keys never leave hardware. No private key import.
3. **UI parity**: Keep Settings > Security > SSH keys maximally close across Mac and mobile. On mobile, show public key with Copy and native Share (no GitHub link), plus Create key and Delete key. Add Copy public key to Mac shared key rows for parity.
4. **Push-to-wake**: Reuse existing APNs/FCM pipeline with a short-TTL (90s) `ssh-approval` wake push and daemon-side public-key advertising (`WORKSPACE_CONTRACT_REVISION = 9`). Zero new push configuration or DB migrations.

## Verification constraints

- Linux host can run `bun test` (daemon), Vitest (protocol, app, mobile TS), Biome lint, TypeScript typecheck, and visual UI checks via the fixture renderer (`apps/desktop/scripts/screenshot.ts`).
- Native Swift (Xcode / iOS device) and Gradle/Android SDK builds cannot run hardware Secure Enclave / BiometricPrompt on this Linux host unless Android SDK is installed (check during Stage 2; otherwise verify native syntax/structure carefully and report what was not run on device).
