# Look at the hosted panel

Mounts the real `HostedBrowserPage` over a real relay, an enrolled worker and sandboxed Chromium, in a hidden Electron
window. The relay side is [the earlier pipeline relay fixture](https://github.com/reforma-ai/clowdy/blob/060bb1b9c6ce26c47f7bc14c2016c7cfc3127f96/.briefback/clo-281-browser-automation/remote-next/pipeline-relay/relay.test.ts).

1. Run that relay in the Chromium image with `/evidence` mounted and port 5391 published as `127.0.0.1:5691`.
2. Copy `/evidence/connection.json` here. It holds a throwaway token; delete it afterwards.
3. From the root: `CLOWDY_RENDERER_PORT=5689 CLOWDY_VITE_CACHE_DIR=/tmp/vite-panel node .briefback/remote-browser-rework/panel/vite.mjs`.
4. From `apps/desktop`: `bun scripts/screenshot.ts --url 'http://127.0.0.1:5689/?fixtures=static' --out /tmp/panel.png
   --eval "import('/@fs/<root>/.briefback/remote-browser-rework/panel/panel.tsx')" --eval "__panel.open()"`.
