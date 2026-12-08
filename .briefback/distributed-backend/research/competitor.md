# bb: a central server and distributed host daemons

## Scope and evidence

The likely product referred to as "gebb/bb" is [bb](https://getbb.app/), published under [get-bb/bb](https://github.com/get-bb/bb). Its public documentation explicitly describes the exact Tailscale, mobile, and several-execution-machine scenarios under discussion. Reviewed on December 7, 2026 (local date); source snapshot `fffbbd0f35dec4d9a9b262f9652e7ccdb97a4ce2`. This is a comparison of documented behavior and selected code, not a running installation or audit.

## Topology and data ownership

bb distinguishes two independent roles: an interface (desktop, browser, mobile) that controls one bb server, and a host daemon that runs work for that server. One server computer owns threads, its database, and settings. Any enrolled execution machine can carry a project source and a thread environment. The server computer is also an execution machine and is marked as the server in the machine list. Clients and execution machines connect to the server, not to each other. The docs advise using an always-on host; if it is offline, clients cannot reach bb and running threads may stop. The public product material does not establish a multi-tenant collaboration service comparable to Clowdy's proposed hosted backend.

The code corroborates the split. `apps/server/src/db.ts` opens and migrates the server database. `apps/server/src/services/threads/thread-environment-placement.ts` resolves project sources and environment placement, records provisioning state in the database, and calls host RPC. `apps/host-daemon/src/server-client.ts` consumes the host-daemon protocol for session establishment, event batches, interactive requests and tool calls. This is evidence of a separate contract, but not evidence that every provider's resume state is portable across hosts.

## Setup and interaction

The desktop app can select its own server, an account-paired server, or a custom URL. Selecting a remote server disables launching the desktop's local server. Browser clients and phones need no execution daemon. A local editor helper is optional on a browser computer; host-specific operations are absent on phones. Remote daemon enrollment is separate from browser access. The server generates an installer for a host-only package and its enrollment credential. It supervises the resulting process on macOS/Linux, supports native Windows installation, and can self-update the host against the server's compatible package. Each joined server has a distinct daemon instance, data directory, and local port, so a single execution machine can be enrolled with multiple independent servers without changing its own full installation.

Once a host is enrolled, the user creates a logical project from a selected machine's folder or maps an existing project's source to that machine. The new-thread flow chooses a target machine without switching the entire server. This directly matches Clowdy's desired worker choice alongside the existing worktree choice. Machine names are display conveniences; stable IDs disambiguate duplicate names.

Remote access supports a managed bb connect route, a private Tailscale Serve route using HTTPS and MagicDNS, and configurable LAN/manual routes. Authentication and route availability differ between modes (some newer sign-in features remain experimental); Clowdy should not copy bb's less restrictive historical network-trust assumptions. Device pairing and machine enrollment are distinct responsibilities. A machine's local CLI can access server operations using the daemon's authenticated local proxy, demonstrating how agent tools can operate on a server-owned task or project without embedding a backend credential in every agent session. General settings are centrally served; machine-specific configuration and provider environment variables remain local. Remote desktop keybindings/theme refresh periodically rather than with a real-time link.

## Implications for Clowdy

- **Adopt** the server/client/host separation, stable machine placement, per-machine project-folder mapping, headless packaging, and separate device versus worker enrollment concepts. The server can be the local desktop machine, an always-on Linux server, or a Mac mini; no special OS is required by the architecture.
- A single all-in-one user-facing installer may supply all roles, while a mobile/web client supplies none of the execution components. Hosting the authoritative data on one machine and executing on another are independent choices. Clowdy could offer one backend/workspace profile and provision multiple worker registrations against it; one physical worker may eventually have several isolated registrations, but the initial release need not support this.
- Server-side conversation history makes another client able to display and continue a *reachable original host's* conversation without having that host's checkout or provider session locally. If the original worker is offline or removed, the historical transcript can remain available but execution and exact continuation may not be possible. Reading another user's transcript requires a separate permission decision; central storage alone does not imply sharing files or agent credentials.
- **Do not assume** bb's central server is already equivalent to the proposed Clowdy multi-user cloud backend; its cited topology is a single server and devices/hosts using that server. Clowdy's explicit team and worker access model, offline execution semantics, and cloud history retention require independent decisions.

## Primary sources

- [bb multiple-device documentation, pinned source](https://github.com/get-bb/bb/blob/fffbbd0f35dec4d9a9b262f9652e7ccdb97a4ce2/docs/multiple-devices.md) — architecture, enrollment, server choice, routing and device access.
- [Platform documentation](https://github.com/get-bb/bb/blob/fffbbd0f35dec4d9a9b262f9652e7ccdb97a4ce2/docs/platform-support.md) — desktop and mobile capability differences.
- [Configuration documentation](https://github.com/get-bb/bb/blob/fffbbd0f35dec4d9a9b262f9652e7ccdb97a4ce2/docs/configuration.md) — persisted settings and provider configuration.
- [Server database initialization](https://github.com/get-bb/bb/blob/fffbbd0f35dec4d9a9b262f9652e7ccdb97a4ce2/apps/server/src/db.ts), [thread environment placement](https://github.com/get-bb/bb/blob/fffbbd0f35dec4d9a9b262f9652e7ccdb97a4ce2/apps/server/src/services/threads/thread-environment-placement.ts), [host-server client](https://github.com/get-bb/bb/blob/fffbbd0f35dec4d9a9b262f9652e7ccdb97a4ce2/apps/host-daemon/src/server-client.ts) — selected source corroboration.
- [Public work-from-anywhere guide](https://getbb.app/guides/work-from-anywhere) — consumer-facing mobile and remote use.

Open: exact event durability through server outage, complete session migration behavior across providers, and multi-user isolation implementation were not examined. No live network or UI tests performed.
