# Distributed behavior and adopting the boundary

## Critical invariants

- Define installation-stable worker IDs independent of IP, OS hostname and desktop session. A machine may host multiple users/workers. Persistent worker identities, scoped credentials and revocation are required even in private deployments.
- Project ID and folder ID are logical; project placement is a mapping of (worker, project, folder) to a worker-local checkout. Only a worker resolves a path. Chat/run IDs include worker routing metadata and execution attempt identity. Task keys are unique within the shared scope, not globally across standalone installations.
- The backend owns the shared task claim and uniqueness check. An exclusive claim is created transactionally and has a lifecycle (requested, accepted, rejected, active, completed/interrupted). Timeouts mean uncertain/unreachable, not proof that the process stopped. A network disconnect cannot imply another worker may safely repeat work. Require explicit force/handoff policy and show duplicate-work risk.
- Use stable command IDs and persistent acknowledgment/receipt state for retryable messages. Retrying an RPC whose outcome is unknown must not launch another ACP session. Idempotence means return the same accepted command/result to duplicate delivery. Do not promise exactly-once provider execution or Git side effects.
- Worker writes durable run events beside changes to local state in its transaction; retries use a unique logical event ID and backend deduplicates. Backend persists a projection plus its own cursor. Separate event sequence per source/run, per-record revision and central feed cursor. The current compacted UI event log is not suitable as an immutable inter-node delivery spool. Reconcile via snapshots/checkpoints; define retained outbox bounds, batching/backpressure and rebootstrap when data is too stale.
- Privacy scope applies to metadata, stream messages, tool traces and attachments separately. A central transcript requires sharing rules, retention/deletion, content access checks, attachment transfer and handling of local absolute paths. A shared task comment or summary can carry sensitive data too.
- Maintain authenticated, encrypted communication between backend, clients and workers, with scoped capabilities, member identity and rotation. A private network or common token does not distinguish Bob from Alice; no public team service with the current broad listener. A single trusted personal instance may avoid complex collaboration accounts initially, but tenant and principal boundaries belong in the data model from day one.
- Central authorization establishes who can request an operation; local worker validates placement, owner policy and capability. Worker-private permissions and approvals cannot be granted by an unauthenticated shared task mutation.

## Failure cases to verify in a later prototype

These are research implications, not completed tests or implementation stages.

| Fault | Required observable result |
|---|---|
| Two members request same task start concurrently | One accepted claim unless explicit force; duplicate delivery does not create second run |
| Backend connection lost after start sent but before response | Status is pending/unknown; retry reconciles same run, no second provider prompt |
| Worker offline for a day | Shared board and permitted stored history remain visible; machine-bound operations clearly unavailable |
| Worker loses process | Local recovery interrupts/settles it; backend displays interruption after sync, not success |
| Backend outage during local ACP turn | Worker can finish per accepted policy; task mutation shows uncommitted/error until confirmed |
| Worker reports out-of-order/duplicate events | Backend projection is consistent; no duplicate comments/transcript entries |
| User switches from remote VM to laptop | Existing chat remains bound to VM; new chat can select local worker; logical project and task list unchanged |
| Member removed or worker revoked | Access is refused and reconnect blocked; policy resolves already accepted work and queued uploads |
| Cross-OS path/reference | Central record stays portable; worker resolves local path or explains missing checkout |
| Migration of two standalone stores with same task prefix | Stable IDs preserved or explicitly mapped; human keys remapped with an audit mapping, links verified |

## Transition considerations

Existing databases are user data. A migration should preserve standalone use and never merge files by blind SQL copy. Back up database plus attachments/required documents; preserve old worker-native run/session IDs, local paths and provider state; choose a canonical logical project and map physical placements. Existing independently generated IDs are convenient but not a substitute for identity mapping. Task human-key collisions require user-visible mapping or import namespace. Preserve task dependencies, comments, labels, references, archived items and links. Import is repeatable and reports counts and rejects. A read-only export/dry-run validates link consistency before applying. Keep cutover one-writer: after joining a backend, shared task writes go there, not to the old local task authority.

Important coupling hotspots: task start, task archive/delete, run/task link, agent task tools, automations/autopilot, task detail reads, settings, root snapshots and remote selection. Migrate authority before attempting to distribute worker scheduling. In an initial standalone-compatible extraction, the same service interface can have an in-process backend; no necessity for a second always running process on every laptop. Later an install/service role can expose it remotely. Use a different data directory and explicit configuration for roles so backend and worker cannot open the same file as independent authorities.

## Open questions

- Whether users join a single backend or several organizations at once, and how personal spaces remain private.
- Whether worker-offline execution can update local draft task changes or only queue commands for later. Recommended no automatic last-write-wins task conflict resolution; show pending/rejected and use versions or semantic commands.
- Whether companies may assign tasks to any shared worker, or only users choose their own worker. Private-by-default reduces accidental access to credentials or code.
- Whether team run summaries are adequate, or readable chat history is needed from day one.
- Whether shared docs are Git-backed, backend-managed documents, artifacts, or all three; do not conflate paths, repository identity and portable documents.
- Retention and backup obligations, deletion, membership permissions, cloud vs self-hosting and offline access policy. These need product decisions before a real delivery plan.

No live partition, cross-OS deployment, migration, replay or throughput experiment was executed; the failure table describes proposed acceptance behavior. Current source baseline and prior research links are in index.md.
