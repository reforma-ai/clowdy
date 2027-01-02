# Plan: Share hardware-backed SSH keys from mobile devices

Feature task: `CLO-1306`
Research: `.briefback/mobile-ssh-keys/research/index.md`
Checkout: `/root/Clowdy/projects/clowdy` (branch `next`)

## Settled decisions

- **Platforms**: iOS + Android mobile hardware SSH keys with push-to-wake over existing APNs/FCM pipeline (zero extra push configuration). Windows desktop is out of scope for this run.
- **Key types**: Hardware-backed ECDSA P-256 keys only (iOS Secure Enclave + Android Keystore preferring StrongBox, biometric-gated). No private key import.
- **UI parity**: Unified Settings > Security > SSH keys across Mac and mobile. Mobile shows public key with Copy and native Share (no GitHub link), plus Create key and Delete key. Mac shared key rows also gain Copy public key for parity.
- **Backward compatibility**: Bump `WORKSPACE_CONTRACT_REVISION` to 9 (`SSH_RELAY_ADVERTISE_REVISION = 9`) so mobile clients only send `advertise` / `clientId` messages to upgraded daemons and degrade gracefully to foreground-only on older daemons.

## Shared contracts

### 1. Protocol (`packages/protocol`)
- `WORKSPACE_CONTRACT_REVISION = 9`, `SSH_RELAY_ADVERTISE_REVISION = 9` in `packages/protocol/src/workspaceCapabilities.ts`.
- `packages/protocol/src/sshRelay.ts`:
  - `sshRelayAdvertisedKeySchema = z.strictObject({ blob: data, comment: z.string().max(200) })`
  - `sshRelayDesktopMessageSchema` adds optional `clientId` on `hello`, and `{ type: 'advertise', clientId: relayId, keys: z.array(sshRelayAdvertisedKeySchema).max(32), wakeable: z.boolean().optional() }`.
- `packages/protocol/src/sshAgent.ts`:
  - Pure, runtime-agnostic helpers: `sshMpint`, `encodeEcdsaP256PublicKeyBlob`, `encodeOpenSshPublicKey`, `derEcdsaToRawRS`, `encodeEcdsaP256Signature`, `encodeSshSignResponse`, `sshKeyType`, `parseSshSessionBind`, `parseSshSignRequest`.
- `packages/protocol/src/backend.ts`:
  - Add `'ssh-approval'` to `BACKEND_PUSH_KINDS`.

### 2. Native mobile plugin (`apps/mobile/src/native/clowdyNative.ts`)
- `NativeHardwareSshKey`: `{ id: string; name: string; publicKeyPointBase64: string; backing: 'secure-enclave' | 'strongbox' | 'keystore'; createdAt: number }`
- Methods on `ClowdyNativePlugin`:
  - `sshKeyCapabilities(): Promise<{ supported: boolean; biometric: 'faceId' | 'touchId' | 'biometrics' | 'none'; hardwareBacked: boolean }>`
  - `sshKeyList(): Promise<{ keys: NativeHardwareSshKey[] }>`
  - `sshKeyCreate(options: { name: string }): Promise<{ key: NativeHardwareSshKey }>`
  - `sshKeyDelete(options: { id: string }): Promise<void>`
  - `sshKeySign(options: { id: string; dataBase64: string; prompt: string }): Promise<{ signatureDerBase64: string }>`

### 3. Shared UI bridge (`packages/app/src/bridge/sshKeys.ts`)
- `SshKeySource`: `'secretive' | 'onepassword' | 'agent' | 'file' | 'secure-enclave' | 'strongbox' | 'keystore'`
- `SshSharedKey`: adds optional `publicKey?: string` (full OpenSSH public key line, provided by both Mac and mobile).
- `SshSharingState`: adds optional `deviceKind?: 'mac' | 'phone'`, `canManageKeys?: boolean`, `biometricLabel?: 'touchId' | 'faceId' | 'biometrics'`, `biometricAlwaysRequired?: boolean`.
- `SshSharingUpdate`: adds `{ type: 'createKey'; name?: string }` and `{ type: 'deleteKey'; fingerprint: string }`.

## Stages

- [x] **Stage 1 (`CLO-1307`) — Protocol helpers, daemon offline key routing, and SSH wake push** (`906fd04b7`)
  - Depends on: none
  - Owns: `packages/protocol/src/sshAgent.ts`, `packages/protocol/src/sshAgent.test.ts`, `packages/protocol/src/sshRelay.ts`, `packages/protocol/src/workspaceCapabilities.ts`, `packages/protocol/src/backend.ts`, `packages/i18n/messages/desktop/{en,ru,es}.json` (only `desktop_notification_status_ssh_approval`), `apps/daemon/src/ssh/channel.ts`, `apps/daemon/src/ssh/agents.ts`, `apps/daemon/src/daemon.ts`, `apps/daemon/src/backend/worker/worker.ts`, `apps/daemon/src/backend/push/{provider,apns,fcm,service}.ts`, `apps/daemon/test/ssh-relay.test.ts`, `apps/daemon/test/backend-push.test.ts`
  - Check: `bun run test` in `packages/protocol`, `bun test test/ssh-relay.test.ts test/backend-push.test.ts --timeout 20000` in `apps/daemon`, typecheck + lint on touched packages.

- [x] **Stage 2 (`CLO-1308`) — Native iOS Secure Enclave and Android Keystore SSH key plugins** (`f4797d00b`)
  - Depends on: none (runs in parallel with Stage 1)
  - Owns: `apps/mobile/ios/App/App/ClowdyNativePlugin.swift`, `apps/mobile/ios/App/App/Info.plist`, `apps/mobile/android/app/build.gradle`, `apps/mobile/android/app/src/main/java/app/clowdy/mobile/ClowdyNativePlugin.kt`, `apps/mobile/android/app/src/main/java/app/clowdy/mobile/StatusNotifications.java`, `apps/mobile/android/app/src/main/java/app/clowdy/mobile/ClowdyMessagingService.java`, `apps/mobile/android/app/src/test/java/app/clowdy/mobile/StatusNotificationsTest.java`, `apps/mobile/src/native/clowdyNative.ts`
  - Check: `apps/mobile` typecheck + lint, plus Gradle unit tests if JDK/Gradle is available on host.

- [x] **Stage 3 (`CLO-1309`) — Unified cross-device SSH keys UI (Mac + Mobile) and desktop public-key parity** (`01a6d6b32`)
  - Depends on: `CLO-1307`
  - Owns: `packages/app/src/bridge/sshKeys.ts`, `packages/app/src/platform/mobileHooks.ts`, `packages/app/src/root.ts`, `packages/app/src/features/settings/SettingsWindow.tsx`, `packages/app/src/features/settings/SecurityPage.tsx`, `packages/app/src/features/settings/SecurityPage.test.tsx`, `packages/app/src/features/sshKeys/*`, `apps/desktop/src/main/ssh/sharing.ts`, `apps/desktop/src/main/ssh/sharing.test.ts`, `packages/i18n/messages/desktop/{en,ru,es}.json`
  - Check: focused Vitest tests in `packages/app` and `apps/desktop`, visual screenshot inspection of both Mac and mobile SSH keys UI via fixture renderer, typecheck + lint.

- [x] **Stage 4 (`CLO-1310`) — Mobile SSH key sharing controller, relay client, and push-to-wake wiring** (`aa7a77cb4`)
  - Depends on: `CLO-1307`, `CLO-1308`, `CLO-1309`
  - Owns: `apps/mobile/src/native/mobileSshKeys.ts`, `apps/mobile/src/native/mobileSshKeys.test.ts`, `apps/mobile/src/native/mobileBackends.ts`, `apps/mobile/src/native/mobileBackends.test.ts`, `apps/mobile/src/native/mobilePush.ts`, `apps/mobile/src/native/mobilePush.test.ts`, `apps/mobile/src/native/platformBridge.ts`, `apps/mobile/src/native/platformBridge.test.ts`, `apps/mobile/src/App.tsx`
  - Check: `bun run test` + `bun run typecheck` + `bun run lint` in `apps/mobile`.

## Verification & review

- After Stage 4 integrates, run affected build, typecheck, lint, and focused test suites across `packages/protocol`, `packages/app`, `apps/daemon`, `apps/desktop`, and `apps/mobile`, plus visual screenshot check of both Mac and mobile SSH keys Settings + Approval views.
- Run one independent code review (`review` role thread) covering the combined security-sensitive SSH key relay, native crypto plugins, push-to-wake flow, and unified UI.
- Commit verified slices cleanly by path on `next`, push `origin next`, and open/update PR against `main` per `GITFLOW.md`.
