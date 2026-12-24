# Consistent local and remote workspaces

**Task:** `CLO-887`

**Goal:** A chat or draft keeps the same workspace and supports the same native operations when reached locally, through SSH, or through Cloud.

**Decisions:** Resolve a draft's native project and wire identity at the workspace boundary. Keep the saved UI journal and request IDs stable across failures and restarts. Preserve owner and project authorization and explicit offline behavior. Keep path containment on the daemon. Negotiate compatibility only as far as each peer can advertise it and preserve compatibility with peers that lack new metadata.

**Research:** [Device workspace parity audit](research/index.md).

## Stage 1 — Draft routing and recovery (`CLO-888`)

- [x] Use the same annotation draft reference contract in the native daemon and the relay's route policy.
- [x] Bind composer, browser capture and sidebar draft operations to the same native project and draft identity. Keep upload ownership and pending sends on their original device.
- [x] Verify a saved draft's text send, discard, recovery after a lost response, and recovery after another window bound or closed it.

**Done when:** A persisted draft opens, sends and closes on its bound device even when the sidebar Space ID differs, and interrupted sends preserve the original destination and request identity.

**Commit:** `f0bde3c94` (`fix(chats): unify draft recovery across devices`).

**Checks:** 175 composer, chat and enrolled-device tests, 157 browser, capture and fixture-state tests, 251 protocol policy tests, and 26 daemon annotation and draft lifecycle tests passed. The disposable integration exercised the renderer transport against native, SSH preferred proxy and Cloud relay paths, reconnecting and replaying the saved commands. The renderer regression exercised two daemon bindings, including a stale remembered device for the chat. App, daemon and protocol typechecks passed. Independent review completed.

## Stage 2 — File links and connection compatibility (`CLO-889`)

**Depends on:** `CLO-888` supplies the draft contract advertised by the new negotiation.

- [x] Open absolute paths inside the selected checkout consistently, preserving the daemon's containment checks and remote path policy.
- [x] Use the negotiated capability set when available and report incompatibility separately from offline. Preserve the health fallback for peers that send no capability metadata.
- [x] Verify native, SSH preferred and relay behavior through focused adapter and integration checks.

**Done when:** File links and failures behave consistently within the authorized workspace, and supported peer combinations connect with a usable capability set.

**Commit:** `6062f2a32` (`fix(workspace): align remote paths and connection capabilities`).

**Checks:** 58 desktop workspace adapter tests, 94 app file link, web and registry tests, and 11 daemon relay and adapter tests passed. The checks use explicit legacy, older revision and missing health responses, including a disposable relay with a simulated older worker offer. App, desktop and daemon typechecks and the localization build passed. Independent review completed.

**Coverage limit:** No installed Docker 1, live SSH server, visual UI check or mixed deployed binaries. The integration suite exercises the production proxy and relay with disposable services. Older native peers without the additive bound chat metadata may report the collision only after an attempted send.
