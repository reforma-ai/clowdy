# CLO-1027 real hosted adapter slice

Continuation of CLO-1027 under CLO-1020 from `9bd9a1e0d`. Working chat `cht_01MAW43M0FBRNPKH7S036CAYS7`; coordinating chat `cht_01MAPQRE36YRA94FDG9H6NYY5K`.

Settled: retain both existing BrowserRepl intents, native default and existing site approval. Verified worker execution alone permits optional hosted runtime selection. No production enablement until CLO-1028 supplies and proves the actual viewer selector. Agent strings never authorize selection. No viewer/control/pointer transport edits; CLO-1030 owns those paths.

One bounded runtime stage with coordinated implementation/check steps:

1. Agent-only hosted.ts hooks reuse launch and lifetime policies without a viewer snapshot. Server-created run tab, bounded committed top-level navigation on held target, exact existing-page attachment and fail-closed cancellation. Preserve startup diagnostics and pointer cleanup.
2. Internal optional hosted runtime factory consumes HostedExecutions, broker and a trusted exact selection source. No default provider. Keep grant lifetime independent of viewer/request; check current execution and selected identity before/after awaits and publication.
3. Separate disposable authenticated worker + Store BrowserRepl Chromium fixture proves both intents, approval/denial, redirect suppression, held-tab navigation, observe/click/type/screenshot, detach and takeover. Focused legacy tests/types/lint and independent scoped review before delivery.

Ownership: hosted_adapter writes hosted.ts agent hooks; review_observation writes hostedRuntime.ts; runtime_fixture writes new real fixture. Root integrates, reviews and records evidence. No live services, user windows, Docker 1/2 or commits/PRs.
