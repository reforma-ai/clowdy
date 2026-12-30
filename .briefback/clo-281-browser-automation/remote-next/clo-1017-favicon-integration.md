# CLO-1017 integrated favicon delivery

Implemented after REPL observation1f68790d3, uncommitted. This integration changes exactly apps/daemon/src/browser/hosted.ts and apps/daemon/test/hosted-browser-stream.test.ts. Existing isolated helper files hosted-favicon.ts/test, optional protocol favicon metadata and hosted app wiring remain in use; no keyboard/native/relay registration edits. Committed Auto/agent behavior preserved.

DebugPipe.optional uses existing sequence/pending map and same tab CDP session. Its timeout/abort removes only its request, timer and listener; late response ignored. Mandatory send behavior unchanged. Tab clears/aborts icon work at explicit navigation start and document/viewer transitions, detach/replacement/close. Fixed helper runs asynchronously outside frame and input queues. Completion must still match request/viewer and live pipe before caching. PNG state appears in current frame; omission clears. Static page recaptures on successful completion. Retrieval stays same-origin PNG, credentials omit, redirects refused, bounded input/dimensions/normalized output validated by schema; unsupported/error remains nonfatal placeholder.

Verification:

- Full hosted-browser-stream suite in disposable sandbox Chromium156:28 tests/275assertions exit0
- Newly added actual favicon/public-auth-missing-slow/trusted pointer navigation case:1test exit0 (added after broad process loaded, separate focused run)
- REPL hosted-agent.test.ts:6tests/52assertions exit0
- Final daemon and app typechecks exit0; scoped daemon Biome exit0
- Read-only independent review found no confirmed defects
- Five actual HttpTransport/enrolled relay/HostedBrowserPage hidden Electron runs exit0: public650,missing320,slow650,reattach650,auth650. Screenshots inspected. Device-only icon port not host-published; metadata carried data PNG, no client origin fetch. Device requests had neither Cookie nor Authorization despite HttpOnly profile cookie. Slow fetch left tab usable for trusted pointer navigation; stalled optional CDP case covered by focused fake pipe tests

Exact setup/logs/screenshots/limits: [archived relay evidence](https://github.com/reforma-ai/clowdy/blob/fc03143dc71fe79c340ac93d1f6fe9e43432e03d/.briefback/clo-281-browser-automation/remote-next/favicon-relay/README.md). Containers, Vite and temporary tokens removed by fixture owner. Local disposable relay only, not deployed Cloud; no physical credential rotation or bandwidth benchmark. ICO/cross-origin icons remain unsupported. Keyboard explicitly open for later slice. No commits/PR/push/deployment/live app or device changes.
