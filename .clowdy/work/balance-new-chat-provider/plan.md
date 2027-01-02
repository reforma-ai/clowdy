# Balance new chats across provider quotas

**Feature task:** CLO-1372

**Research:** [Current selection and quota behavior](research/index.md)

**Decisions**

- Use Automatic as the default when no provider is selected. Keep Last used and fixed providers available in Settings.
- Rank one model per usable provider on the chat's device. Use the last model picked for each provider or its default when the remembered model is absent. An automatic selection does not update model history.
- Pick the highest measured quota score. Prefer the last used provider on ties. If all measured models are exhausted, consider providers with unknown quotas before falling back to the last used provider.
- Keep manual choices and inherited Ask choices ahead of the automatic default. Refresh recommendations as quota and model data arrive before a first send or explicit model pick.

## Stage 1: Share the quota calculation

**Stage task:** CLO-1373

- [x] Move the existing calculation to the shared protocol module. Preserve delegation's neutral weight when there is no measured quota.

**Verify:** Run the quota and selection cases in `apps/daemon/test/threads.test.ts`.

**Evidence:** 24 focused daemon tests passed, including Antigravity's distinct quota pools with current and legacy windows. Independent review confirmed the legacy case where one pool has reset while another still has a live limit.

## Stage 2: Apply the default in new chats

**Stage task:** CLO-1374

**Depends on:** CLO-1373

- [x] Rank eligible model choices in the composer and expose Automatic in Settings → Chat.
- [x] Verify the provider and exact model on first send and test the setting and manual override.

**Verify:** Focused composer, agent-screen and settings tests, changed-file lint and affected package types. Inspect the rendered settings at desktop and compact widths.

## Integrated verification and delivery

- 242 app tests passed across the composer, settings, model picker, provider display and account preferences. Nine focused agent-screen and ranking cases passed.
- App, daemon and protocol typechecks passed. Changed-file lint passed. Two failures in the wider agent-screen suite reproduced on the unchanged base, in folder folding and the worktree PR badge.
- In the isolated desktop fixture, Settings rendered at 1344px and 420px. With Claude at 82% session usage and Codex at 13% weekly usage, the draft showed the remembered GPT-6 Luna at Extra high.
- The feature is ready on the chat branch. The running Clowdy Dev daemon and renderer use the main checkout of `next`, so local integration waits for that checkout to be safe to update.
