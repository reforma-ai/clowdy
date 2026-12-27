# CLO-1020 disposable observation proof

From the repository root:

```sh
bun .briefback/clo-281-browser-automation/remote-next/clo-1020-fixture/run.ts
```

Needs installed workspace dependencies/Electron, Docker, the existing `clo1013-bench-chromium:latest` image, and the namespace seccomp profile at `/tmp/clo1013-scratch/seccomp/playwright-seccomp.json`. Override that profile path with `CLO1020_SECCOMP`.

The script builds only temporary bundles. Electron runs a hidden nonfocusable window with a temporary user-data directory; it does not launch Clowdy or use its daemon. Chromium runs as the image's non-root user in a fresh network-isolated container with its sandbox enabled. Both serve only their own fixture page. Temporary data and the disposable container are removed after completion.

Electron exercises the existing BrowserAgent action entry on a real BrowserViews tab. Chromium exercises the extracted observation helper with a test-only debugging-pipe adapter; its input/screenshot commands are host primitive checks, not an alternate agent dispatcher. No production viewer/grant wiring is supplied by the fixture. See `../clo-1020-report.md` for the exact evidence and remaining integration work.
