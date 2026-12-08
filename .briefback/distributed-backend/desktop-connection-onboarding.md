# Desktop machine connection onboarding

**Task:** CLO-662

## Product decision

Use an API key for MVP authentication. Individual client accounts and pairing invitations can wait. Remote access is opt-in and local operation remains private by default. Rotating a key must invalidate the previous credential without changing the local daemon credential or deleting any data.

## Product flow

The local machine's Settings dialog has a Connection section below Access. It reports whether remote access is off, enabled, or unknown. For an existing listener, it shows the address and port with copy actions. The intended setup adds key management and a protected connection before the user can enable incoming access from this dialog.

Add machine opens Direct first. Use the existing terminology and private-network guidance. Keep identity, transport protection, and permissions separate from the collaboration backend's membership.

## Stage 1 — Credential isolation (CLO-663)

- [x] Separate credentials for the existing direct and loopback listeners when a dedicated direct key is configured.
- [x] Reject the other listener's credential across HTTP and socket authentication.
- [x] Check rotation in an isolated fixture.
- [x] Revoke an existing direct credential locally, close its connections, and preserve revocation across restart. Store the digest only.
- [ ] Protected transport and desktop credential lifecycle.

The existing configured direct listener retains its previous behavior when no dedicated key is supplied. No new listener or remote operation is enabled by this change. The direct transport still has the daemon's existing broad privileges and relies on an operator-managed trusted network.

## Stage 2 — Machine settings (CLO-664)

- [x] Read the local daemon's reported direct address, without passing credentials through the new bridge.
- [x] Show status and copyable host and port only for an existing listener.
- [x] Turn off an existing listener after local confirmation.
- [ ] Desktop activation and key management.
- [x] Visual acceptance of the existing Add machine dialog; current Machine settings controls are covered by the renderer test.

## Stage 3 — Acceptance (CLO-665)

- [x] Two independent desktop connection clients against a disposable loopback health fixture: valid and invalid credentials, restart and disconnect.
- [x] Existing daemon credential isolation, rotation, revocation and restart on disposable loopback fixtures.
- [x] Document the supported Linux and desktop flows and explicitly identify unavailable incoming desktop setup.
- [ ] Two installed desktop instances using the incoming-access setup UI, after Stages 1–2 implement it.
- [ ] Windows and actual macOS-to-macOS acceptance. The macOS arm64 fixture checks are not an installed-host test.

## Checks

The credential isolation and metadata changes passed 18 daemon tests and 74 desktop tests, both package typechecks, and scoped Biome. The tests use disposable fixtures; they do not establish that two installed desktops can connect. No running installation was changed or restarted.

The revocation follow-up passed 19 daemon tests (129 assertions), 75 desktop tests, both package typechecks and scoped Biome. It verifies that an existing event stream closes, a remote credential cannot reach the local revocation route, and restart does not restore the revoked key. The desktop test verifies the confirmation and trusted-window restriction. Incoming activation and key issuance remain unimplemented.

### Acceptance update (CLO-665)

On macOS arm64, the desktop connection, proxy, secret-storage, service, daemon probe, IPC and renderer suites passed 165 tests (exit 0). The daemon direct, server control and installer suites passed 67 tests with one existing platform skip (exit 0). The new client integration tests use actual loopback sockets with a health-only fixture and test restart and disconnection in addition to the existing mock-based state tests. Hidden Electron rendered the Direct dialog at 1100 × 800 (`/tmp/clo665-add-machine.png`, exit 0, existing `windowFitsHalf` warning). No real desktop credentials, network listener on a non-loopback interface, installed desktop pair or Windows host was used.
