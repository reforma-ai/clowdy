# Hosted usability proposal (CLO-1017)

Proposal only. Shared protocol/capture files remain untouched pending coordinator scheduling after capture review.

Negotiate an explicit next stream version/capability; preserve v1/HTTP. Strict v1 metadata cannot accept unsolicited new fields. No device-kind guesses or downgrades on auth/timeout failures.

Auto fit: optional bounded autoSize {width,height} on viewport action only with viewport:null. Missing size retains 800×600. Store effective Auto size separately in existing tab, invalidate revision on resize, discard stale frames/input. Client measures content area and coalesces rounded/clamped changes. Crop remains CSS input geometry; next metadata may confirm effective size. Encoding bounds stay independent of CSS size; mobile emulation unchanged.

Typing: bounded text action (e.g.4096 UTF-8 bytes) and finite key/modifier press action, both with displayed revision on existing ordered tab line. No script/debugger objects. Preview focus owns typing; address stays local. Composition commits once; avoid duplicate keydown/input text; clear queued typing on hide/scope change. Clipboard reads outside minimum.

Page icon: optional small bounded raster icon bytes/MIME and icon revision in next metadata, sent only on change. Larger payload requires session-scoped owner-authorized read. Device browser retrieves icon in its own network/session context, bounds/rasterizes it, discards late navigation results. Client uses revocable Blob URLs; never fetches icon origin locally. Bound redirects/bytes/dimensions/lifetime; no generic proxy or page SVG/HTML injection. Capture-side retrieval proof required before advertisement.

Adding HTTP-only actions requires positive stream control allowlist: current frame/close exclusion would accidentally admit new non-control actions. Keep existing browser/session and relay authority.

Expiry fix requires no server change: preserve last confirmed displayed address, drop image/input/session identity, let explicit Reload/Open HTTP-open within current device/project/worktree/auth generation. Never auto-reopen or replay after scope change. Typed draft stays separate. Structured session_expired reason may improve copy later; do not infer from all auth/unavailable errors.

Required proof: actual Auto CSS size, emulation, Unicode/composition/edit keys, device-only loopback icon without local fetch, stale input on resize/navigation, late icon after switch, explicit reopen after idle retirement and v1 fallback.
