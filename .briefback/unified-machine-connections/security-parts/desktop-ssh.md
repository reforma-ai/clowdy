# Desktop SSH backend connection and credential handling (reviewer: orchestrator, code reading only)

Scope: `apps/desktop/src/main/backends/{ssh,service,secrets,store,client,ipc,index}.ts`, `apps/desktop/src/main/remote/{ssh,trust,probe}.ts` at f0774a8dc.

## Findings

### D-1 High, LAUNCH BLOCKER (functional and credential routing): the IPC parser drops the SSH settings
- Location: `apps/desktop/src/main/backends/ipc.ts:12-30` (`parseRemoteInput`), unchanged since 627e6a198; sender `apps/desktop/src/renderer/features/backends/BackendDialog.tsx:150-154, 324-332`.
- Property: confidentiality of the member credential; fail-closed transport selection.
- `parseRemoteInput` rebuilds the input from `name`, `url`, `token`, `ca` only. `ssh`, `fingerprint` and `id` (edit) are discarded before `BackendService.addRemote` sees them. Every SSH test calls the service directly, so the IPC boundary is untested for these fields.
- Effect in the real app: an SSH add arrives as a plain connection to `http://127.0.0.1:<port>`. `checkBackendUrl` (`service.ts:73-90`) accepts http on loopback, so the member credential is sent in clear text to whatever listens on that port of the user's own computer, and the host fingerprint step never runs. A rogue local listener on that port would receive the credential. Edits of an SSH connection become non-SSH edits and drop `ssh` from the stored record.
- Remediation: parse and validate `ssh` (reuse `checkBackendSsh`), `fingerprint` (bounded string) and `id` (`parseId`) in `parseRemoteInput`; fail closed if `ssh` is present but malformed. Also refuse a loopback http URL without `ssh` when it equals no local backend (optional hardening, see D-4).
- Test to add: IPC-level test that `addRemote` with `ssh`, `fingerprint`, `id` reaches the service unchanged and that a malformed `ssh` rejects.
- Confidence: confirmed in code.

### D-2 Medium: the bearer goes to the tunnel endpoint before the backend is authenticated; backend identity is not a secret
- Location: `service.ts` `#target`/`#addRemote` (identity call with the bearer, around `service.ts:990-1010` and `#addRemote`), `ssh.ts:112` (readiness probe is unauthenticated `/v1/identity`).
- Property: backend authenticity, credential confidentiality on a multi-user remote host.
- Trust in the remote end rests on the SSH host key plus "whatever listens on remote 127.0.0.1:port". `backendId` is returned by an unauthenticated route and is not a proof, so another local account on the remote host that takes the port could replay it and receive the bearer; the quarantine on `backendId`/`userId` mismatch only triggers after the bearer was sent.
- Remediation: document that SSH mode assumes a single-tenant remote host; stronger options: a backend-signed challenge against a public key pinned at enrollment, or a Unix-domain-socket forward with `0600` permissions. Verify identity unauthenticated first and only then send the bearer (reduces but does not remove the exposure).
- Confidence: plausible (design-level).

### D-3 Low: local forwarded port is reachable by any local process
- Location: `ssh.ts:98-100`, `remote/ssh.ts:328-340`, `remote/probe.ts:59-75`.
- The `-L 127.0.0.1:<port>` forward serves all local users and processes; unauthenticated routes are exposed to them, authenticated ones still require the bearer. Port selection is close-then-bind (TOCTOU) but `ExitOnForwardFailure=yes` (`remote/ssh.ts` commonOptions) makes ssh exit if another process won the race, so the tunnel fails rather than sending data to the wrong listener. Same caveat as D-2 for a rogue listener started after a failed bind is not reachable.
- Remediation: acceptable; note in docs. Optionally add a per-session random `Host`/header check on the backend side or a socket forward.

### D-4 Low: plain-http loopback addresses are accepted for any non-SSH connection
- Location: `service.ts:70-90`.
- A manually typed `http://127.0.0.1:<any port>` is accepted for a remote connection and carries the bearer in clear text to any local process on that port. This is the exposure that makes D-1 harmful. Remediation: reject `http:` loopback unless it is the app's own backend or an `ssh` connection.

### D-5 Info: positive controls verified in code
- Host trust: app-owned `ssh_known_hosts`, `StrictHostKeyChecking=yes`, `BatchMode`, `UpdateHostKeys=no`, `GlobalKnownHostsFile` null, agent/X11 forwarding off, `ControlMaster=no`, config-provided forwards refused (`remote/ssh.ts` commonOptions; `resolveHost`), `--` before host, host/user/port validated (`ssh.ts:10-28`).
- First contact needs a user-entered fingerprint that must match a fresh rescan (`remote/trust.ts:172-197`); ProxyJump-only first contact refused before any credential is sent (`ssh.ts:73-77`); the fingerprint is displayed only after an independent-verification prompt.
- Credential: encrypted by `safeStorage` per connection, files `0600`, dir `0700`, atomic write with `wx` temp, never in `connections.json` (`secrets.ts`, `store.ts`); durable `.pending` marker fails closed when rollback fails; quarantine persists across restarts for SSH identity mismatch.
- HTTP client: no redirects followed, 8 MiB response cap, 15 s timeout, pinned CA only for https (`client.ts`); renderer never sees bearer; request path allowlist rejects traversal and encoded slashes (`service.ts:43-68`); IPC senders go through `assertTrusted`.
- Remote URL for SSH must be exactly `http://127.0.0.1:<port>/` (`ssh.ts:58-68`).

### D-6 Low: identityFile is only checked for control characters
- Location: `ssh.ts:17-19`. Any path the user types becomes `-i <path>` (`%` escaped). The value comes from the user's own UI input, so this is a hardening item: bound the length, require an absolute path, and check it is a regular file readable by the user.

### D-7 Low: every request pays a credential read plus identity round trip; the SSH identity quarantine is permanent until edit/removal
- Usability and availability, not confidentiality. A remote that reinstalls and receives a new `backendId` locks out the connection until the user edits it (an edit with a different backend is refused with "Backend or account identity changed", so removal and re-adding are the only recovery). Document the recovery path.

## Tests run
- `clowdy with-lock tests -- bun run --cwd apps/desktop test src/main/backends src/main/remote/ssh.test.ts src/main/remote/trust.test.ts`: 9 files, 196 tests passed (vitest summary; the shell did not capture the exit code separately, the run printed no failures).

## Not covered
Real OpenSSH, packaged Electron app (safeStorage on Linux without keyring, Windows), renderer XSS/CSP (outside this scope), `assertTrusted` implementation.
