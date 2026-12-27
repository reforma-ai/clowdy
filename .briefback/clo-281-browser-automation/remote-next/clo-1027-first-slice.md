# CLO-1027 first safe admission slice

Partly implemented and verified. The injected ordinary-tool seam is ready; no authenticated production capture/provider or hosted create/navigation gate is installed. CLO-1027 and parent CLO-1020 remain In progress.

## Exact changes

- New daemon browser/hostedAdmission.ts: trusted runtime dependency, Store-backed admission validation and live authority/lifetime checks
- New browser/hostedAdmission.test.ts: disposable Store/harness tests with an equivalent hosted connection
- browser/repl.ts: resolve the two existing intents through that dependency, preserve origin approval, pin chosen runtime, refuse bypass/fallback and fence retained results/errors
- runs/browser-tools.ts: optional dependency injection into existing BrowserRepl
- runs/tool-kit.ts, runs/tools.ts and daemon.ts: optional DaemonOptions.browserAdmission→ToolDeps→ordinary toolsFor composition
- This note and clo-1027-admission-contract.md plus evidence hashes

No broker.ts change was needed. No edits to hosted.ts, stream/worker/viewer, CLO-1026/CLO-1025 files, native attachment, protocol, manifests or production target selection. No commits, push, PR, live apps, window focus or Docker1/2.

## What works in the isolated seam

The existing computer_js/BrowserRepl action path supports both intents: first goto validates and approves its URL before a trusted create operation; subsequent goto uses the held tab's existing navigate action; attachSelected resolves the exact trusted session/tab and approves its actual URL without navigating it. No agent session/grant selector, parallel action API or parallel approval switch is added.

The server-only HostedAdmissionRuntime declares daemonId, currentExecution(owner), and select(owner,intent,operationSignal). It returns native or an internally constructed HostedAdmissionTarget containing source worker, execution identity, authority generation, run/chat/project, authenticated owner principal, daemon and registered folder/worktree, enrollment identity, execution lifetime, fresh checkAuthority and open operations. Selected adoption also requires exact session/tab/URL. open's short operation signal is distinct from the execution-owned grant lifetime.

Store checks require an existing active matching run/chat/project and actual registered working place, before and after awaited authority checks. Actor principal/backend/worker scope must be explicit and consistent; Store owner absence never constructs owner authority. Current execution and captured identity are checked again on use and publication. Captured validators/open/lifetime cannot be swapped after selection. Lifetime abort immediately releases the held grant.

The source callback is a trusted producer contract, not authentication by itself. A source='worker' field, enrollmentId string or fake test generation does not prove the worker boundary. No default provider is installed; missing dependency retains native behavior. Configured selection failures stay failed, not later native fallback. Before route choice, initial resume/inventory/availability cannot bypass admission: the safe first seam requires goto or attachSelected. Existing unconfigured native behavior remains unchanged.

Authority is fenced before browser actions, after approvals/responses and before staged publication, and before final successful or error output. An extra check after asynchronous recovery prevents retained browser logs leaking if authority changes during recovery.

## Verification and limits

Base assignment09b1ba49d4ca6dec14f0bc650a746feb4dcc19ad; final focused checks occurred with concurrent checkout HEADf2a9ebe7f81b69280dd2bbe45962535b4d564f6a plus the uncommitted owned files. SHA-256 evidence identifies the final owned code/test inputs; it is not a full environment attestation.

- Final admission file:21 Store-backed tests/55 assertions, exit0 (worker check after final recovery correction). Earlier parent-run19 tests also passed before two added cases
- Existing broker/REPL:144 tests/438 assertions, exit0
- Final daemon bun run typecheck:exit0
- Scoped Biome7 files and whitespace checks:exit0
- Independent review passed after corrections to async Store validation, intent capture, initial resume/inventory routing, retained success/error output and recovery publication fences

Tests exercise ordinary toolsFor→computer_js with Store-backed run ownership and an equivalent hosted adapter: create→held navigation, successful selected adoption preserving exact session/tab/URL with no navigation, denial before selection/open, invalid actor/principal/daemon/place/execution/selected/direct source, source-modeled same-ID enrollment replacement, lifetime abort, authority change during read/approval/recovery, validator/lifetime replacement and failed selection followed by a proposed native downgrade. Existing native regressions remain green.

The authority producer and hosted endpoint are test equivalents. No real WorkerStore credential replacement or authenticated command capture is executed; visible approval is spied at the existing RunService callback, not a rendered permission dialog. No actual new Chromium admission test is claimed: the real browser fixtures prove previously implemented actions after manual fixture grant, not this missing production admission source. No full suite was run.

## Required next hooks, deliberately unconnected

See clo-1027-admission-contract.md and research/hosted-admission/ownership.md. The existing authenticated command entry must capture an admission-owned binding before first-start and resumed driver launches in runs/messages.ts, with a new execution nonce each turn. Install only after transaction commit and before the launch callback; rollback must drop it. Queueing must not overwrite the current binding. Queued delivery/retry/handoff/restart and fresh resumed installation are not proven by this slice.

Worker actorContextOf must preserve the authenticated owner principal it currently drops. A real non-secret enrollment revision must detect same-machine membership replacement; createdAt cannot serve that purpose. Validate the current WorkerStore link/Space/enrollment before use/publication. Direct hybrid commands must never inherit worker authority from a project link. A positively negotiated hosted start must enter the same authenticated worker scope or prove an equivalent binding. Until these proofs exist there are no new gate callers.

CLO-1026's released adapter will need create(intent,operationSignal) to server-create/navigate a run session, wait for committed URL and return a normal staged opening using execution lifetime. Selected adoption must resolve CLO-1028's exact UI selector at the authenticated worker boundary, then reuse existing attachAgent with no navigation. Later goto must navigate the held target/root session and reapply existing redirect origin approval/generation fences. The panel's actual same-session selection/display is CLO-1028. The dependency alone does not implement these hooks or authorize any arbitrary ActorContext/session supplied by a client.
