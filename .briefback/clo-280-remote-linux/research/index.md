# Persistent remote Linux daemon

Snapshot: 2026-11-28, repository `cf5c9466837683199efe4debc862dfe2e98d6f4d`. Question: what must change to run the whole Clowdy runtime on user-controlled Linux and reconnect a desktop securely? This is research for CLO-280, not an implementation or a completed implementation claim.

The daemon already owns persistent data, agent execution and terminal sessions; its HTTP API is intentionally local. A verified SSH connection with a local-only forward is the strongest first candidate because it preserves that API's loopback assumptions. It still needs secure discovery of the current remote port and token, connection management, host identity, clear remote path semantics, and an independent Linux installation and service. A daemon restart is not a reconnect: running turns become interrupted and terminals are lost.

- [Current runtime and recovery](runtime.md) — source paths, lifecycle, files, processes and reconnect
- [Transport, deployment and checks](transport.md) — options, security, versioning, ranked next moves and end-to-end scenarios

Key entry points: `apps/daemon/src/daemon.ts` and `main.ts`; `apps/daemon/src/http/server.ts`; `apps/desktop/src/main/daemon.ts` and `daemonKeeper.ts`; `apps/desktop/src/renderer/daemon/httpTransport.ts`; `apps/daemon/src/terminals/service.ts` and `runs/service.ts`.

Open product decisions: supported Linux distributions and architectures; single-user SSH account versus independently revocable clients; how first host trust, SSH authentication and changed keys are presented; how many remote environments can be active; whether to support non-systemd hosts; who initiates upgrades and what happens to active work; remote folder selection, attachments, clipboard, editor and preview behavior; desired multi-client and offline conflict semantics.

Limits: read-only source and current primary documentation review, not a full security audit. No real Linux machine, network interruption, service, provider login, installer, migration, upgrade, or UI flow was run; no supported remote feature is inferred from individual reusable pieces. Platform-specific Linux dependencies, complete filesystem/attachment call paths, multi-client interactions, and all engine implementations need deeper validation. The earlier `.briefback/agent-factory/research/remote.md` was used as a starting point and checked against the named source paths.
