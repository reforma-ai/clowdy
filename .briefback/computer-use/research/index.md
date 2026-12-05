# Computer use candidates for Clowdy

Research snapshot: 2026-12-05. Question: which public projects could supply code or design for native application control on macOS and Windows, including a visible agent pointer, while letting Clowdy expose its own CLI to different agents? The candidate comparison is a source review; a later isolated macOS probe is linked below.

## Recommendation

Evaluate **Munim Computer Use** first for the visible cursor and background-oriented macOS input. It has a separate native cursor overlay and a Windows implementation, under Apache-2.0. Its desktop operations are primarily exposed as an MCP server, so using it behind a Clowdy CLI needs an adapter or a narrower extraction. Evaluate **Open Computer Use** alongside it as the more direct CLI candidate; its upstream cursor image has a specific provenance issue described below. Use **Microsoft Hybrid Computer Use** as the reference for persistent CLI sessions, element identity, and Windows automation; its own README targets a desktop reserved for the agent rather than a shared desktop.

The initial macOS fixture probe does not validate a backend choice: Finder, pointer behavior, packaging, and permission persistence still need checking. Windows is outside the first-release gate. Claims below identify the code and author documentation, not our own runtime results.

## Prototype

[macOS prototype](prototype.md) records an isolated Munim accessibility and cursor-window probe, the failed unauthenticated Codex preflight, and remaining image and history checks.

## CLI and JavaScript API

[CLI and JavaScript research](cli-js.md) compares ways to expose a Codex-like API through `clowdy`, including session state, images and native backends. The current browser keeps its page across calls but creates a fresh JavaScript sandbox each time; variables do not persist. The current CLI prints text and does not forward the structured image content that the browser's MCP path can return. Both gaps require design and provider checks. A CLI exposed to agents can still wrap an internal native helper, whether that helper speaks MCP or another protocol. The prototype tested a native fixture; no provider comparison has been completed.

## BB and Chrome

[BB browser research](bb-chrome.md) separates BB's official embedded/headless Browser Automation from an independent community extension for already open Chrome tabs. The latter uses native messaging and `chrome.debugger`; neither was run here. The user's failed BB attempt is not diagnosed, and which capability they used is unknown.

## Existing Clowdy seams

At repository HEAD `b0723820e5fc7997f8e6b487a52ea1dd99fba9f9`, `apps/daemon/src/cli/clowdy.ts` describes a session-scoped CLI shim: it fetches commands from the daemon bridge and invokes them over a loopback connection. `apps/daemon/src/cli/args.ts` derives flags and help from tool schemas. An OS-control command could follow that model, but this research did not establish whether the existing bridge supports screenshot transport or a persistent native computer session without changes.

`apps/daemon/src/runs/browser-tools.ts` exposes the current browser as a JavaScript tool with per-run state and history. `apps/desktop/src/main/browser/browserCursor.ts` draws an SVG in the top web document; it is not an overlay on arbitrary app windows. Existing browser-control lifecycle and user-handoff behavior are relevant integration points, not evidence that native application control already exists.

## Candidate comparison

### 1. Munim Computer Use

[Repository at `8b2866c66c5de83e8b4d6e6bf14ca2f08eae52f5`](https://github.com/munimtechnologies/munim-computer-use/tree/8b2866c66c5de83e8b4d6e6bf14ca2f08eae52f5). Root license is Apache-2.0; its README credits MIT arc-cua ideas. Check all notices and third-party dependencies for the exact files retained.

- `macos/Sources/AgentCursor.swift` creates a separate nonactivating `NSPanel`, sets `ignoresMouseEvents`, draws and animates a custom cursor, and moves it through a Unix socket. It documents a small companion app bundle. `windows-linux/src/platform/agent_cursor_windows.rs` supplies a separate Windows overlay. Their code is a concrete starting point for a cursor outside the target app's DOM.
- `macos/Sources/main.swift` implements accessibility actions and a background-click path using private SkyLight interfaces, along with per-process event delivery. Its README describes a short focus loan for some keyboard and click operations. The private API may change; its behavior and user interference are untested here.
- README claims Windows UI Automation and classic Win32 paths can target windows without moving the physical pointer; fallback paths can use the actual pointer. This is not equivalent to universal background input.
- The native implementations are Swift on macOS 14+ and Rust on Windows/Linux; upstream build commands are `swift build -c release` and `cargo build --release`. README documents Accessibility and Screen Recording setup on macOS, embedding profiles and a separately bundled cursor app. Bundling, signing and permission behavior need their own verification.
- Its documented desktop tool interface is MCP-oriented. The binary also has setup and diagnostic subcommands, but this review did not find a general per-action desktop CLI equivalent to `clowdy computer click`. Do not assume `--profile` provides such an interface.

Sources: [README and platform caveats](https://github.com/munimtechnologies/munim-computer-use/blob/8b2866c66c5de83e8b4d6e6bf14ca2f08eae52f5/README.md), [macOS overlay](https://github.com/munimtechnologies/munim-computer-use/blob/8b2866c66c5de83e8b4d6e6bf14ca2f08eae52f5/macos/Sources/AgentCursor.swift), [native input](https://github.com/munimtechnologies/munim-computer-use/blob/8b2866c66c5de83e8b4d6e6bf14ca2f08eae52f5/macos/Sources/main.swift), [license](https://github.com/munimtechnologies/munim-computer-use/blob/8b2866c66c5de83e8b4d6e6bf14ca2f08eae52f5/LICENSE).

### 2. Open Computer Use

[Repository at `e551c13e7082ce4c097234137582fbf4a1bc647a`](https://github.com/opensymph/open-computer-use/tree/e551c13e7082ce4c097234137582fbf4a1bc647a). The root code license is MIT, with additional notices for upstream-derived code and a cursor image.

- The README documents `ocu call` for invoking tools from a shell and `--calls` for sequences in one process. Its `OpenComputerUseKit` includes `OpenComputerUseCLI.swift`, `AccessibilitySnapshot.swift`, `SkyClickSimulation.swift`, and `SoftwareCursorOverlay.swift`; Windows uses Go and Win32/UI Automation in `apps/OpenComputerUseWindows/`. A CLI adapter is plausible but actual process lifetime, ref continuity and image delivery need to be measured.
- macOS uses Swift 6.2 and macOS 14+ according to `Package.swift`; it has a visual cursor and background click implementation. The README's Windows table does not claim cursor parity; verify it instead of assuming it. Global input fallback can move the physical pointer and requires opt-in in the project's CLI.
- **Do not copy its baseline cursor image on the strength of the root MIT license.** `THIRD_PARTY_NOTICES.md` says `assets/cursor/official-software-cursor-window-252.png` was extracted from the official Codex computer-use plugin. `SoftwareCursorGlyphRenderer.swift` loads that image by default. The notice does not establish a license from OpenAI for reuse. Its code also documents derived Cua Driver SkyLight code and associated MIT notice. Determine rights and provenance for each selected file and asset before copying.

Sources: [README and CLI](https://github.com/opensymph/open-computer-use/blob/e551c13e7082ce4c097234137582fbf4a1bc647a/README.md), [third-party notices](https://github.com/opensymph/open-computer-use/blob/e551c13e7082ce4c097234137582fbf4a1bc647a/THIRD_PARTY_NOTICES.md), [overlay implementation](https://github.com/opensymph/open-computer-use/blob/e551c13e7082ce4c097234137582fbf4a1bc647a/packages/OpenComputerUseKit/Sources/OpenComputerUseKit/SoftwareCursorOverlay.swift), [package manifest](https://github.com/opensymph/open-computer-use/blob/e551c13e7082ce4c097234137582fbf4a1bc647a/Package.swift).

### 3. Microsoft Hybrid Computer Use

[Repository at `3dce91a97018837ea4bf5522924e6851ec2cb4a0`](https://github.com/microsoft/Hybrid-Computer-Use/tree/3dce91a97018837ea4bf5522924e6851ec2cb4a0). Root license is MIT; `THIRD_PARTY_NOTICES.md` lists MIT and Apache-2.0 adapted portions and Windows dependencies. Preserve the relevant notices for any copied files and dependencies.

- `computer-use` CLI and Python SDK share a daemon and retain element refs across separate commands. `computer-use/internal/transport/cli.go` and `docs/CODE.md` describe the dispatch and identity contract. This is a useful reference for the requested CLI, including stale refs and concurrent input.
- macOS uses Swift, AXUIElement, CoreGraphics and ScreenCaptureKit; Windows uses .NET 8, FlaUI UI Automation and Win32. macOS requires Go 1.22+, Swift 6.2+ and a provider app; Windows build also requires .NET SDK, PowerShell 7+, Python and LLVM. Runtime packaging and signing would add work for Clowdy.
- Its README explicitly targets a desktop dedicated to the agent. Some macOS source paths implement background input, but that is not evidence of a complete non-interference guarantee. A Codex-style visible pointer was not established by this review.
- Some macOS files use private SkyLight SPI. Its platform documentation says native CI does not check actual desktop input or OS permission flows.

Sources: [README](https://github.com/microsoft/Hybrid-Computer-Use/blob/3dce91a97018837ea4bf5522924e6851ec2cb4a0/README.md), [CLI and daemon](https://github.com/microsoft/Hybrid-Computer-Use/blob/3dce91a97018837ea4bf5522924e6851ec2cb4a0/docs/CODE.md), [platforms](https://github.com/microsoft/Hybrid-Computer-Use/blob/3dce91a97018837ea4bf5522924e6851ec2cb4a0/docs/PLATFORMS.md), [third-party notices](https://github.com/microsoft/Hybrid-Computer-Use/blob/3dce91a97018837ea4bf5522924e6851ec2cb4a0/THIRD_PARTY_NOTICES.md).

## Open questions and limits

- Whether macOS `AX` actions, screenshots and per-window input work reliably for Finder, Electron and native dialogs without focus disruption; whether multiple displays, minimized windows and Retina coordinates work. Private SPI and accessibility coverage can differ by OS version and app.
- Windows cursor parity, target integrity levels, modal dialogs, actual input paths and signed distribution need testing on Windows. A project advertising Windows support is not proof of equivalent behavior.
- Compare the candidate's CLI session identity and reference lifetime with Clowdy's per-run and per-chat bridge, including screenshots returned to models and the timeline. No integration or model-specific test was run here.
- Confirm the licenses and provenance of every selected source file, bundled image and dependency; adapt notices as required. No third-party code was copied.
- The user is separately investigating how Codex integrates its own browser surface; that result is not available here and no conclusion about its internal browser architecture is made.
