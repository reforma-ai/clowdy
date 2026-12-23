# Plan: keep the app responsive on flaky network (CLO-872)

Research: `research/findings.md`.

## Settled

- The freeze is the renderer's main thread falling behind (the daemon then backpressures its loopback socket and every
  request on it waits). Fix the renderer churn first; the daemon side reduces load and adds the diagnostics to prove it.
- A failed cloud read never empties navigation: keep the last good result per connection until that connection is gone
  (disconnected or signed out), not merely slow.
- Apply shared-space results only when they changed (ids and fields that matter); keep object identities stable.
- Poll for shared spaces no more often than every 15 s, refresh at once on window focus and on events that already signal a
  change; skip polls while the cloud is unreachable.
- A visibility change is not a wake: only OS resume and `online` wake, debounced; neither bypasses device cooldowns twice
  in a row.
- One resync per device reconnect (single-flight per device); `connecting` shows the card only after ~3 s.
- Idle liveness back to 30 s for remote transports; a probe timeout first lets pending frames be read before dropping.
- Daemon: no change to backpressure semantics; add session id, transport and backpressure on/off to the logs; pass abort
  signals into git routes; cache GitHub repository grants for a few minutes (cleared on denial); network timeouts 10 s.

## Stages

- [x] CLO-873 Renderer churn and reconnect storms. Owns `packages/app/**` (and `apps/desktop/src/main/**` only if a fix
  needs it). Thread: renderer.
- [x] CLO-874 Daemon load and diagnostics. Owns `apps/daemon/**`. Thread: daemon.

Independent; run in parallel in this worktree. Review: one independent reviewer over both. Final gate: package tests for
`packages/app` touched suites, daemon touched suites, typecheck and lint of both packages.

## Landed

- d210ca75d socket liveness 30 s with re-check; 7626cc81c syncing card delay; 638fcc5d1 shared spaces, wake, device resync;
  9c51212f2 review fixes (joined failed open retry, visible tab probe, prune shared projects). (CLO-873)
- 9598900e3 git read cancellation, socket diagnostics, GitHub grant cache and 10 s timeouts; 42954a715 shared cancelable git
  loads, grants kept on nested 404s. (CLO-874)
- Review: passed with 4 nits, all fixed. Not done: resync reads on the background lane (needs daemon lane change).
- Final checks on 9c51212f2: packages/app stores, daemon, backends, shell 1591 passed; daemon focused suites 72 passed,
  daemon typecheck clean; packages/app typecheck only the 7 pre-existing stale i18n errors in untouched files.
  Not checked: the real app on a flaky network.
