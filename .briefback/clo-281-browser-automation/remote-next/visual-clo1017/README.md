# CLO-1017 disposable visual check

Actual HostedBrowserPage rendered with the existing styles/components and RootStoreProvider in hidden Electron, against a synthetic disposable transport (not a daemon, Chromium capture, or relay). No product source changed for the fixture. All final screenshots below were opened with view_image and inspected.

Started from apps/desktop: `CLOWDY_RENDERER_PORT=5387 CLOWDY_VITE_CACHE_DIR=/tmp/clo1017-visual-vite node ../../node_modules/vite/bin/vite.js --config vite.config.ts`. This was the only server started; stopped its exact listener PID 23184 with SIGTERM (exit 143). Hidden screenshot subprocesses exited 0. No live app/device touched.

The fixture is fixture.tsx. Runner copies are clo1017-shoot.mjs and clo1017-visual-enter.js; the runner originally ran under /tmp and reads that /tmp enter script. It invokes existing `bun scripts/screenshot.ts` with `?fixtures=static&visualMode=<mode>`, imports fixture.tsx through Vite, enters a disposable URL, waits 700ms, returns image dimensions and recorded transport requests, then captures.

Passed visual states:

- clo1017-stream-650.png: 650×680 CSS viewport, 800×600 JPEG decoded through Blob URL, frame fitted 650×487.5 with toolbar visible
- clo1017-stream-320.png: 320×680 CSS viewport, 800×600 JPEG fitted 320×240; address remains editable and navigation/viewport controls fit; no horizontal overflow
- clo1017-legacy-650.png: missing stream capability uses old HTTP polling, same screenshot presentation
- clo1017-error-650.png: failed open shows visible error and disabled navigation, no old image
- clo1017-install-320.png: Chromium missing state, installation explanation and Install button fit narrow viewport
- clo1017-loading-650.png: pending HTTP open shows existing centered Loading state

Stream evidence: one HTTP open followed by attach with the same session ID, one Blob JPEG load, then acknowledgement sequence 1. No frame polling. Real DOM image click near center sent x=0.5, y≈0.499 and revision 0. Unmount/hide and remount attached the exact same session, produced another render acknowledgement, and sent neither HTTP close nor another open. Legacy evidence: HTTP open then HTTP frame requests, no attach.

Final observed HostedBrowserPage.tsx SHA-256: b9a5846609913ad0ad639c64ccca7cbe7a9a80ffc3536b5f03121b12eac76043. Other authors were still working; coordinator owns final diff/type/test checks.

Limits: screenshot transport directly emits decoded frame data, so this verifies component presentation/render acknowledgement/lifecycle, not WebSocket codec/auth/refresh, actual browser input, idle recovery, slow network throughput, deployment, or integrated relay revocation. Explicit tab close/device-switch cases remain covered by author tests rather than these screenshot flows.

Discarded setup attempts: first dynamic import returned an uncloneable module (changed eval to return true); fixture initially lacked a flex container and image layout was zero height (corrected fixture only, reran final screenshots). One loading run crossed a Vite reload and failed; reran successfully. These are not product defects.
