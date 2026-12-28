# CLO-1028 verified disabled selection and presentation slice

Task CLO-1028 under CLO-1020; prerequisite CLO-1031. Working chat `cht_01MAW43M0FBRNPKH7S036CAYS7`. Baseline `d26c24bbe2549744a1d97f66c4e3bd30a963e63e`, with uncommitted owned files listed and hashed in [clo-1028-source.sha256](clo-1028-source.sha256). Other dirty backend/worker authority files belong to CLO-1031; benchmark and other feature artifacts are unrelated.

## Implemented, disabled by default

Owner-only strictly parsed POST `/v1/projects/:id/browser-target` supports place-bound manual creation, explicit selection and exact run/tab/place resolution. It has a distinct negotiated workspace operation with 4096-byte body limit. No new daemon command was added. Its optional service defaults absent; hostedBrowserTargets capability is not advertised. Desktop hybrid routing sends this operation through the worker, matching hosted streams.

HostedBrowserTargets holds only session/selection/run references to injected authority. Creation binds exact registered folder/worktree and resolved paths. Legacy unscoped sessions cannot gain scope retroactively. Scoped sessions authorize HTTP, stream, inspection and attachment, including alternate legacy endpoints. Actual target close/idle exit removes retained references. Execution and presentation lifetimes are separate, allowing scoped presentation to survive normal run finish or takeover while its authority remains valid.

Pending adoption rechecks explicit selection through inspection, approval and asynchronous attachment; later passive selection changes do not revoke established grants. Independent review found and closed that race. The committed server-created execution actor retains its original private proof; arbitrary copied fields still supply none.

Approved history carries a hosted marker derived from the daemon attachment. The existing preview resolves and explicitly selects the exact target before showing it in Browser. Marked hosted targets cannot fall back to native or reopen their URLs. The panel override bypasses routed-native presentation, attaches without open/navigation, and detaches on passive cleanup. Manual cache is separate. Optional UI methods preserve older shells.

## Checks

- Daemon agent/targets/runtime/REPL: 145 passed, 489 assertions, exit 0
- Runtime after test-only UUID correction: 3 passed, 5 assertions, exit 0
- History/admission: 42 passed, 134 assertions, exit 0
- Real authenticated worker capture regression: 7 passed, 46 assertions, exit 0
- Protocol hosted-browser/workspace: 291 passed, exit 0
- App viewer: 29 passed; transport/preview: 15 passed; page/links: 44 passed (88 total), exit 0
- Final daemon, app and protocol typechecks: exit 0; earlier transient prerequisite and owned typing errors corrected
- Scoped Biome on owned source/test groups passed
- Independent scaffold review passed after race fix; production authority semantics remain outside this proof

App commands from packages/app: `bun run test src/features/browser/hostedStreamViewer.test.ts`; `bun run test src/daemon/hostedBrowserStream.test.ts src/stream/BrowserSitePreview.test.tsx`; `bun run test src/features/browser/HostedBrowserPage.test.tsx src/features/browser/BrowserLinks.test.tsx`. No full suite.

## Visual evidence and limits

[Visual report](clo-1028-fixture/visual-report.md) records exact commands, hashes, screenshots and cleanup. Root inspected approval.png and panel.png. Actual live ApprovalCard came from normal ScriptEngine computer tool work; Allow once used HttpTransport run.decide. Actual hosted viewer rendered the same Chromium tab through hide/show without HTTP open/close.

The target was supplied by a trusted fixture wrapper: equivalent presentation evidence, not production selector authority or full SidePanel/place integration. No approval spy or fabricated approval item. Own container/network/Vite stopped, temporary credentials deleted. No live apps/windows/devices, Docker 1/2, commits, pushes or PRs.

## Remaining integration

CLO-1031 must provide backend-proven opaque origin client, active worker/enrollment and independently revocable live authority. Unique grant IDs must not become stable session matching identity. Integrate stable client/route scope, explicit lease ownership/release and transient request identity matching. Never acquire a new unreleased grant for every frame/check or create a second authority registry. TTL/revocation remain fail-closed; no silent renewal.

Production stays off until both stages pass actual panel + HttpTransport + enrolled relay + sandboxed Chromium proof. Still required: actual server selector for both intents, registered-place switching, hostile owner/device/place cases, real run-finish retention, takeover, close/disconnect/revocation and late-result suppression. Direct/unverified hybrid admission remains gated. CLO-1028 and parent CLO-1020 remain In progress.
