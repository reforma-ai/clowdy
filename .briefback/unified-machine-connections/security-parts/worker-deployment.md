# Worker and deployment security review

Revision: f0774a8dc. This is a partial review; the areas listed below as not covered need further examination before drawing a launch conclusion.

## WD-01 — Medium — Service can start with a non-private data directory

- Location: `apps/daemon/server/clowdy-server.sh:596`, `apps/daemon/server/clowdy-server.sh:733`, `apps/daemon/server/unit.ts:76`
- Security property: confidentiality and integrity of service data at rest.
- Description: Both preparation functions warn and continue if chmod fails; the daemon unit also explicitly ignores a failed preparation. If an administrator configures a writable directory owned by another account with permissive access, the service can run while other local users retain access to its contents. Individual files may have their own protections, so exposure depends on their modes and the directory configuration.
- Remediation: Verify ownership and effective access to the configured data directory and fail startup with a clear error if privacy cannot be established. Handle existing deployments with an explicit migration path.
- Defensive test: Configure a writable directory whose permissions the service account cannot change; assert that preparation and startup fail without writing service data.
- Confidence: confirmed in code; impact depends on deployment permissions.

## WD-02 — Medium — Worker has no apparent incoming message or operation concurrency limit

- Location: `apps/daemon/src/backend/worker/worker.ts:85`, `apps/daemon/src/backend/worker/worker.ts:142`, `apps/daemon/src/backend/worker/worker.ts:162`
- Security property: availability of the execution machine.
- Description: The worker parses each incoming WebSocket message and schedules each accepted operation without an evident message-size check or concurrency ceiling in this path. A compromised or malfunctioning paired backend can consume worker memory or execution resources. This assumes a backend already trusted and paired by the machine owner; it does not establish that an ordinary backend user can trigger this condition.
- Remediation: Apply bounded message sizes before parsing, validate envelopes, and limit concurrent and queued operations per backend, with backpressure and explicit rejection.
- Defensive test: Use a synthetic backend fixture to send oversized messages and a burst of valid requests; assert bounded memory, bounded active operations, and recovery.
- Confidence: confirmed in reviewed worker path; transport-level limits and backend-side quotas were not established in this partial review.

## Reviewed without additional findings

- Pairing request uses TLS except for explicit loopback HTTP, refuses redirects, caps response size and applies a timeout (`worker/pair.ts`, `worker/store.ts`).
- Local network configuration requires explicit enablement and verifies certificate validity, hostname and matching key (`backend/network.ts`).
- Worker verifies backend and machine identity in welcome and scopes ordinary requests to its membership (`worker/worker.ts`).

## Tests

No tests run. No hosts were contacted.

## Not covered

The complete worker operation implementations and their authorization chains, GitHub and chat confinement, all deployment upgrade and rollback paths, package contents and modes, test-host scripts, TLS configuration storage permissions, transport-level WebSocket limits, and the requested defensive test coverage have not been fully reviewed. This report does not establish that these areas have no weaknesses. Full suite and live installations were outside the assignment.
