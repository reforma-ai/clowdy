# CLO-1027 trusted admission boundary

The sections below describe the original isolated admission seam. Authenticated capture and enrollment revalidation are now implemented and verified separately in [clo-1027-capture-report.md](clo-1027-capture-report.md); its evidence supersedes the missing-capture statements below. The real hosted target provider and selected-session runtime remain unwired.

First disjoint slice under CLO-1020. No production hosted gate is enabled by this slice. CLO-1026 owns hosted.ts, stream protocol, worker transport and viewer. CLO-1028 owns selection/display integration. No live services or commits.

## Authenticated capture hook

The existing path is worker/tunnel.ts actorContextOf → authenticated dispatch → commands/index.ts scoped Services.actor → commands/chat.ts chat.send → runs/messages.ts sendMessage. A missing Store owner means machine-owner-visible chat; it is not authenticated relay principal or enrollment proof. Visible page URL/title/browserContext remain untrusted context, not authority.

The narrow hook belongs inside the message-start transaction, once the concrete run/chat/place is known but before its actual driver launch. First-start branch creates the run at messages.ts348, saves chat368 and launches370. Resume prepares/resumes at431–439 and launches443. Both need an execution/turn identity; run.id survives resumes. Capture/validate the authenticated admission in memory, then register its committed installation before driver.launch's afterCommit callback. Store.afterCommit is FIFO, drops callbacks on rollback and runs immediately outside transactions; driver.launch itself defers through afterCommit. Revalidate authority at installation and each use/publication. Do not install a binding only in chat.send after sendMessage returns: launch was already queued. Do not capture a new grant in the queued-message branch375–389; it must preserve the currently active turn's binding.

No capture caller is wired while proofs below are absent. Explicitly unsupported paths until separately implemented: automatic queue delivery, provider/session handoff, retry/restart recovery, thread/autopilot/internal sendMessage callers and resumed-turn fresh binding. Old execution must refuse on a new turn, not inherit a run-id-only grant. RunDriver obtains tools at driver.ts822; any retained engine/tool closures also need an execution fence.

## Required binding/selection source

The in-daemon admission owner must keep a non-serialized record with authenticated owner principal, worker backend/machine identity, current enrollment/membership revision, project/Space link, run/chat and execution identity, registered folder/worktree, daemon instance identity and execution-owned lifetime. No credentials in tool inputs, run records, logs or client descriptors. Never extend the originating HTTP or viewer socket signal to impersonate grant lifetime.

The live authority check must resolve the current WorkerStore membership/link and compare the authenticated principal, device/enrollment, Space/project, place and execution. actorContextOf's owner branch currently omits TunnelActor.userId. Preserve the real principal at that authenticated boundary before allowing grants; do not guess it from project or owner absence. WorkerStore.saveMembership preserves createdAt on updates, so createdAt is not a re-pair fence. A real non-secret enrollment revision must change on same-machine credential replacement. These changes need coordinated worker ownership; no fake revision source is installed here.

The selection source accepts the internally admitted execution and place and resolves one currently valid hosted session selection. A UI session UUID is only a selector. Before returning an internal target, resolve it against authenticated principal/device/enrollment/place and exact selection generation; zero/multiple/stale matches refuse. An agent URL or session string cannot supply selection authority. Creation uses a server-created session for the admitted execution, allowing a closed panel. Adoption preserves the exact selected session/tab and returns its actual URL for the existing origin approval.

## Existing intent and approval ordering

The first tab.goto(URL) uses create intent, after existing HTTP(S) origin approval. Later goto uses the held lease's navigate action. tab.attachSelected uses attach-selected intent and approves the selected actual URL through the same existing site approval/staged result machinery. No parallel origin approval switch, global Desktop replacement or second tool is needed. Once a hosted choice is attempted, authority failure cannot become native fallback. Missing configured runtime retains ordinary native behavior; an explicit native choice remains native.

The narrow dependency is server-injected only, passed through DaemonOptions → ToolDeps → toolsFor → browserTools → BrowserRepl. It is not a new endpoint and has no default synthetic provider. Store checks supplement the authenticated binding and must run again after any awaited authority check; they cannot be evaluated only before it. The helper/REPL also need fresh authority before command use and staged publication. A rejected or late result must be discarded and its attachment released.

## Direct versus worker

Hybrid Desktop workspaceConnection prefers direct /v1/commands while hosted HTTP/streaming uses the worker scope. A direct run cannot acquire worker authority because its project is also linked. Prove worker admission first; a future hybrid rollout must negotiate that run start onto the same authenticated worker or prove an equivalent binding. Agent code cannot choose direct versus worker. Until then direct uses native or refuses an explicitly hosted attempt; it does not synthesize enrolled actor data.

## Remaining hosted adapter hooks (reserved to CLO-1026)

The admission runtime needs a trusted create operation which server-creates a session, performs approved navigation, waits for committed URL and returns the ordinary staged opening bound to the run lease. Existing attachAgent only acknowledges an already-open same-URL page. A selected operation must resolve the authenticated exact selection and invoke the same existing attachment mechanism without navigating it. Subsequent URL navigation must keep the target/root session, invalidate prior scoped probes and return actual committed destination metadata for redirect-origin approval before content. Capture/selection validators must remain live across viewer detach and revoke on close/takeover/re-pair/execution change.

These hooks are intentionally not faked or edited in hosted.ts. The isolated dependency tests can verify ordering/refusal with a Store-backed run and an equivalent adapter; they do not prove authenticated entry capture, real enrollment replacement, actual selected panel or sandboxed Chromium creation/navigation.

## Turn and signal ordering details

The committed admission installation must be synchronous with respect to launch ordering: an async afterCommit callback whose validation is pending does not block the next launch callback. Capture a daemon-issued non-secret execution nonce in the authenticated transaction, synchronously check current local membership/link state before installing, and retain live checks on use/publication. Replacing that nonce for the same Run.id invalidates old tool closures. A queued message is not a new running execution; do not renew its active grant or persist credentials in the queue. Queue delivery/restart needs its own proven source/revalidation path and remains unsupported here.

The runtime dependency is daemon-scoped but currentExecution(owner) is per run/turn, allowing concurrent runs. Result checks cover browser output retained across native/wait work and errors, not just immediate broker publication. The internal execution lifetime owns the grant; the short open-operation signal separately bounds creation/admission. The future hosted adapter must not pass a request or REPL per-call signal as the ongoing attachAgent lifespan.
