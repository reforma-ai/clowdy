# OpenDIL for declarative chat widgets

The requested example is an analytics card made from metrics, a chart, a table and a local period selector. OpenDIL 0.5.1 supplies these components and evaluates local expressions in a sandboxed worker. Its isolated mode adds an opaque-origin iframe. The agent can send a DIL block with the data it already has. Clowdy can keep the surrounding Markdown, transport and conversation history.

A Chrome probe streamed a period selector and metric, switched from 12,500 to 56,000 tokens during streaming, then displayed a chart and table without losing the selection. The frame reported an opaque origin. An independent Electron 45.2.1 probe served the exact upstream runtime on the `app://` scheme and received the 0.5.1 ready signal from an opaque origin. These checks used the upstream package in isolation. They did not cover the Clowdy chat integration or native mobile webviews.

OpenDIL needs both packaged runtime files at `/opendil/`; `frame.js` is 7.1 MB uncompressed. Load it only for explicit widget blocks. Preserve the upstream frame CSP and configure the exact frame route with its sandbox response header where Clowdy serves the page. The frame's extra stylesheet keeps figures proportional. The desktop protocol handler ships in the shell. The mobile bundle serves its files through Capacitor, where the iframe attribute and runtime origin check enforce the opaque origin.

- `packages/app/src/stream/AssistantMessage.tsx` enables widget rendering on assistant responses.
- `packages/app/src/stream/Markdown.tsx` and `packages/app/src/stream/markdown/components/CodeBlock.tsx` keep existing Markdown and route marked fences to the renderer.
- `apps/desktop/src/main/protocol.ts` and `apps/daemon/src/backend/web.ts` serve the exact frame route with its own policy.
- `packages/system-skills/skills/` contains on-demand agent instructions, keeping the full DIL specification out of ordinary requests.

[OpenDIL rendering modes](https://opendil.com/docs/rendering-modes/) and [renderer reference](https://opendil.com/docs/renderer/), checked 2026-12-30.
