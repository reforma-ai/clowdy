# BB and Clowdy: feature and plugin research

Snapshot: 2026-11-28. Clowdy source: `11a83829b8541af4afcda15770b4fa7167b7637c`. Question: which BB capabilities and plugins address needs that Clowdy does not yet cover, and which deserve further product work?

Clowdy already has the core of BB's multi-agent workspace: tasks, dependencies, child chats, worktrees, files, terminal, source control and several ACP agents. Its main gaps are repeatable unattended work, first-class external tracker links, browser-based verification and access away from the desktop. BB's plugin platform is a broader strategic difference: its marketplace contains many optional solutions to those needs, not merely extra skills. The highest-value next investigation is a small set of manager-facing workflows, not cloning the entire catalog or SDK.

- [Core product comparison](core.md) — user flows, current Clowdy entry points, capability gaps and limits
- [Plugin landscape and priorities](plugins.md) — official and representative community plugins, platform trade-offs and ranked next moves

Important sources: [BB changelog](https://getbb.app/changelog), [BB marketplace](https://getbb.app/marketplace), [BB orchestration guide](https://getbb.app/guides/orchestrate-coding-agents), and Clowdy's `README.md`, `apps/daemon/src/runs/threads.ts`, `apps/daemon/src/domain/tasks.ts`, `apps/daemon/src/engine/acp/registry.ts`, `apps/daemon/src/skills/`, and `apps/desktop/src/renderer/features/`.

Open questions: Which workflows are most frequent for Clowdy's managers? Are browser testing, scheduled work, or remote check-ins more urgent? Should outside developers be able to extend Clowdy, and with what trust model? What external tracker is the first target? These are product decisions, not established requirements.

Coverage: BB claims are based on current public primary documentation and marketplace descriptions, not a hands-on installation. A representative subset of the marketplace was inspected; its catalog changes and listings are vendor/author claims. Clowdy claims are based on source and existing tests, not running every workflow. No exhaustive whole-codebase proof of absence, live-provider, Windows, remote, accessibility, security or performance test was performed. “Not found” below means no corresponding first-class feature was found in the inspected paths, not proof that agents cannot accomplish it using external tools. `spec.md`, named by `AGENTS.md`, is absent in this checkout.
