> Superseded by CLO-687, Stage 5 of CLO-682. The Direct onboarding, API-key listener and incoming-access controls described below are retired. These notes record historical implementation evidence. Existing records and credentials are preserved; backend enrollment is primary and SSH installation/tunnels remain supported. See `../unified-machine-connections/stage5-evidence.md` for current behavior and verification.

# Desktop machine connection onboarding

**Task:** CLO-662

## Product decision

Use an access token for MVP authentication. Individual client accounts and pairing invitations can wait. Remote access is opt-in and local operation remains private by default. Rotating a key must invalidate the previous credential without changing the local daemon credential or deleting any data.

## Product flow

The local machine's Settings dialog has a Connection section below Access. It reports whether remote access is off, enabled, or unknown. For an existing listener, it shows the address and port with copy actions. Incoming access uses plain HTTP on a trusted network (LAN, Tailscale or VPN), with full daemon access through one access token. TLS, scoped access, device pairing and shared backend membership are outside this MVP.

Add machine opens Direct first. Use the existing terminology and private-network guidance. Keep identity, transport protection, and permissions separate from the collaboration backend's membership.

## Stage 1 — Credential isolation (CLO-663)

- [x] Separate credentials for the existing direct and loopback listeners when a dedicated direct key is configured.
- [x] Reject the other listener's credential across HTTP and socket authentication.
- [x] Check rotation in an isolated fixture.
- [x] Revoke an existing direct credential locally, close its connections, and preserve revocation across restart. Store the digest only.
- [x] Desktop credential lifecycle: runtime enable, rotate, disable, digest-only persistence and failure status.

The existing configured direct listener retains its previous behavior when no dedicated key is supplied. Desktop incoming access is explicitly enabled by the user; its default port is `4747` because the Linux server package has no default. The direct transport still has the daemon's existing broad privileges and relies on an operator-managed trusted network.

## Stage 2 — Machine settings (CLO-664)

- [x] Read the local daemon's incoming access status without exposing its access token; return a new key only from trusted enable and rotate calls.
- [x] Show status and copyable host and port only for an existing listener.
- [x] Turn off an existing listener after local confirmation.
- [x] Desktop activation and key management.
- [x] Visual acceptance of the existing Add machine dialog; current Machine settings controls are covered by the renderer test.

## Stage 3 — Acceptance (CLO-665)

- [x] Two independent desktop connection clients against a disposable loopback health fixture: valid and invalid credentials, restart and disconnect.
- [x] Existing daemon credential isolation, rotation, revocation and restart on disposable loopback fixtures.
- [x] Document the supported Linux and desktop incoming-access flows.
- [ ] Two installed desktop instances using the incoming-access setup UI, after Stages 1–2 implement it.
- [ ] Windows and actual macOS-to-macOS acceptance. The macOS arm64 fixture checks are not an installed-host test.

## Implementation sequence (CLO-663, CLO-664)

1. Daemon: persist the selected address, port and key digest; expose lifecycle routes only through authenticated loopback; preserve environment configuration precedence
2. Desktop: trusted IPC and local interface enumeration; Connection controls and one-time access token display; shared Direct terminology
3. Acceptance: disposable daemon through the desktop Direct client, focused tests, typechecks and scoped Biome; independent review, then daemon, desktop and docs commits

## Checks

The credential isolation and metadata changes passed 18 daemon tests and 74 desktop tests, both package typechecks, and scoped Biome. The tests use disposable fixtures; they do not establish that two installed desktops can connect. No running installation was changed or restarted.

The revocation follow-up passed 19 daemon tests (129 assertions), 75 desktop tests, both package typechecks and scoped Biome. It verifies that an existing event stream closes, a remote credential cannot reach the local revocation route, and restart does not restore the revoked key. The desktop test verifies the confirmation and trusted-window restriction. That earlier slice did not yet implement incoming activation or key issuance; see the runtime lifecycle update below.

### Acceptance update (CLO-665)

On macOS arm64, the desktop connection, proxy, secret-storage, service, daemon probe, IPC and renderer suites passed 165 tests (exit 0). The daemon direct, server control and installer suites passed 67 tests with one existing platform skip (exit 0). The new client integration tests use actual loopback sockets with a health-only fixture and test restart and disconnection in addition to the existing mock-based state tests. Hidden Electron rendered the Direct dialog at 1100 × 800 (`/tmp/clo665-add-machine.png`, exit 0, existing `windowFitsHalf` warning). No real desktop credentials, network listener on a non-loopback interface, installed desktop pair or Windows host was used.

### Runtime lifecycle update (CLO-663, CLO-664)

Daemon slice `081b90fd0` implements authenticated loopback-only status, enable, rotate and revoke routes. Desktop settings persist host, port and a SHA-256 digest in `app_settings`; the daemon returns a generated 64-character access token only from enable or rotate. Rotation and disable close existing connections. Environment configuration wins and is read-only in desktop settings.

On macOS arm64, `bun test test/direct.test.ts test/direct-client.test.ts --timeout 20000` passed (exit 0, 9 tests, 107 assertions), daemon `bun run typecheck` passed (exit 0), and Biome on changed daemon/protocol files passed (exit 0). The Direct client integration test uses the actual desktop `DirectConnection` and proxy against a disposable daemon: issued key connects, old key receives 401 after rotation, replacement connects, enabled state survives restart, disable closes the port and off remains off after restart. Bind failure and environment-managed refusal are covered separately. Independent review prompted shutdown race guards and bounded request-body parsing.

Desktop slice `bb4bfabe0` adds interface selection, trusted IPC, one-time access token display and destructive confirmation for rotation and disable. Add machine → Direct uses the same access token term. Four focused Vitest suites (`ipc.test.ts`, `MachinesPage.test.tsx`, `LocalConnectionDetails.test.tsx`, `EnvironmentDialog.test.tsx`) passed 70 tests (exit 0); desktop typecheck and scoped Biome passed (exit 0 each). Independent review found no remaining blocking findings.

Hidden Electron rendered off, on, failed and environment-managed Connection states in disposable profiles (exit 0 each). Screenshots are `/tmp/clowdy-direct-off.png` (34,797 bytes), `/tmp/clowdy-direct-on.png` (50,336 bytes), `/tmp/clowdy-direct-failed.png` (51,403 bytes), and `/tmp/clowdy-direct-managed-by-env.png` (50,372 bytes), all 1200 × 1400. Images were not inspected. Temporary fixtures and the dedicated Vite process were removed. Physical interaction, two installed desktops, Windows, and visual image acceptance remain unverified. The full suite was not run. No running installation or application data was touched.
