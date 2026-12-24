# Consistent local and remote workspaces

**Task:** `CLO-887`

**Goal:** A chat or draft keeps the same workspace and supports the same native operations when reached locally, through SSH, or through Cloud.

**Decisions:** Resolve a draft's native project and wire identity at the workspace boundary. Keep the saved UI journal and request IDs stable across failures and restarts. Preserve owner and project authorization and explicit offline behavior. Keep path containment on the daemon. Negotiate compatibility only as far as each peer can advertise it and preserve compatibility with peers that lack new metadata.

**Research:** [Device workspace parity audit](research/index.md).

## Stage 1 — Draft routing and recovery (`CLO-888`)

- [ ] Use the same annotation draft reference contract in the native daemon and the relay's route policy.
- [ ] Bind composer and sidebar draft operations to the same native project and draft identity. Consolidate the decision about whether a draft can be edited, retried or closed.
- [ ] Verify the lifecycle of a saved draft over the actual workspace transport, including text send, discard and recovery under a lost response or a definite refusal.

**Done when:** A persisted draft opens, sends and closes on its bound device even when the sidebar Space ID differs, and interrupted sends preserve the original destination and request identity.

## Stage 2 — File links and connection compatibility (`CLO-889`)

- [ ] Open absolute paths inside the selected checkout consistently, preserving the daemon's containment checks and remote path policy.
- [ ] Make the workspace connection use the negotiated capability set when available, report operational compatibility without mistaking it for connectivity, and test compatible skew.
- [ ] Verify native, SSH-preferred and relay behavior through focused adapter and integration checks.

**Done when:** File links and failures behave consistently within the authorized workspace, and supported peer combinations connect with a usable capability set.
