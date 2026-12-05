# A JavaScript computer API through the Clowdy CLI

Research snapshot: 2026-12-05, Clowdy revision `b0723820e5fc7997f8e6b487a52ea1dd99fba9f9`; the tracked tree was clean. The earlier computer-use candidate notes and unrelated remote notes were untracked. This is a source review: no provider, external candidate, native window, or proposed CLI was run.

## Findings

The agent-facing entry point can be a normal shell command that calls the existing Clowdy bridge. That does not require exposing the computer tool as an MCP server to ACP. It also does not decide whether Clowdy talks to a native helper over an internal protocol. Munim currently speaks MCP JSON-RPC over stdio; Clowdy could act as its client internally, or use adapted native components behind its own protocol. The latter needs more integration work. Both choices are untested.

The existing browser implementation has **persistent page state, but not persistent JavaScript variables**. `BrowserRepl.execute` creates a QuickJS engine and `SandboxRun` per call, and `SandboxRun.finish` disposes its context and runtime. The first-call manual explicitly says each call uses a fresh sandbox. The `BrowserRepl` object retains a run's lease and URL; the desktop retains the page. The user's Codex example instead describes a JavaScript session that keeps bindings across calls. Matching it requires a change, not just a CLI wrapper.

Screenshots need a separate design. Browser screenshots currently return as structured image content on the MCP path when the agent advertises image support. A shell command's stdout is text; the current CLI prints only the `text` member of the bridge response and ignores its optional image `content`. A filename in stdout is not itself a picture the model has seen. An agent may have an image-reading tool, but availability, file paths and actual model delivery must be tested per provider and environment. Clowdy can separately store a user-facing timeline thumbnail; that alone does not deliver an image to the model.

## Current path and reuse points

1. `apps/daemon/src/runs/tools.ts` adds `browserTools` for connected desktops. `apps/daemon/src/runs/browser-tools.ts` constructs one `BrowserRepl` with daemon-owned run/chat identity and registers `browser` without the `cli` property. Therefore it is listed as an MCP tool, not as a `clowdy` command.
2. `apps/daemon/src/engine/acp/session.ts` registers a session's tools and spawns the agent. `apps/daemon/src/engine/acp/env.ts` supplies `CLOWDY_CLI_URL`, `CLOWDY_CLI_AUTH` and the shim when CLI tools exist.
3. `apps/daemon/src/cli/clowdy.ts` reads tool schemas from `GET /cli/tools`, parses flags or a file/stdin, then sends `POST /call` to the loopback bridge. `apps/daemon/src/engine/acp/bridge.ts` lists tools carrying `cli` under `/cli/tools`, and other tools under `/tools`; `mcp-stdio.ts` forwards the latter via MCP. Marking a computer tool for CLI can remove the agent-facing MCP dependency for that tool. Other tools in the same session may still use MCP.
4. `apps/daemon/src/browser/broker.ts` keeps browser leases keyed to the run and chat, forwards to the connected desktop and ends them on run end, cancellation or disconnect. `apps/desktop/src/main/browser/` owns actual embedded tabs and input. This is a reusable browser backend, rather than a replacement for operating-system app control.
5. `apps/daemon/src/runs/browser-history.ts` records calls and UI images. `apps/daemon/src/engine/tool-result.ts` attaches a model image separately. `bridge.ts` builds MCP image blocks only for image-capable agents. `test/browser-history.test.ts` checks that model and timeline images can differ.

The bridge has a session token and combines request and session abort signals. Those facts do not establish a reusable computer session lifetime across process restarts, ACP reconnections or agent turns. The broker is run-bound, which may differ from the user's desired Codex-style handle lifetime. Parallel calls already face a `BrowserRepl` busy guard; separate chats and shared native windows need an explicit ownership policy. Existing history has an open duplicate-error case `CLO-558`.

## Entry point alternatives

The examples below describe possibilities, not current commands.

| Shape | State and strengths | Cost and limits |
| --- | --- | --- |
| `clowdy computer js --code '...'` to a persistent session owned by Clowdy | Separate shell processes can target one long-lived session. JavaScript can provide `cua.getApp` and `cua.getTab`, variables and batched logic. Existing run identity and broker are useful seams. | Existing sandbox disposes after each call; retaining a context, top-level bindings, bounded execution, cancellation, memory reclamation and failure recovery all require design and implementation. Specify whether redeclaration works. A session lost on restart must produce an actionable error. |
| Same CLI, fresh JS per call, daemon-owned target handles | Fits the present browser's fresh sandbox. Stable named handles can identify an app or tab across invocations; a single script still batches actions. | Arbitrary variables and closures do not persist, so it does not reproduce the Codex REPL experience. Handle lifetime and stale element references must be explicit. |
| `clowdy computer app/state/click/...` as separate commands | Familiar shell behavior; each command has a small input and a help page. A daemon can retain targets and refs. | More shell calls and repeated output. Branching or loops use shell or another script, not the shared JS API. Cross-call refs, stale state and screenshots still need a contract. |
| Long-running JS process directly launched by an agent | Natural persistent variables and async operations within that process. | It lasts only while the process survives; a shell invocation that exits cannot retain its memory. Agent shells may time out, be sandboxed, or run on a remote host. Reconnection, cleanup, controlled event delivery and output require their own design. |

A combination is possible: make `clowdy computer js` the primary facade and optionally add simple shell commands on the same runtime. This is an architectural option, not a settled product decision. All entry points should route to the same target/session service if added; otherwise separate histories, cursor owners and leases can diverge. For multiline code, the existing CLI parser supports file/stdin fields for tools that declare them; syntax for a computer command remains to be defined. A heredoc avoids shell quoting of JavaScript but adds a tool call's shell wrapper.

## Munim and browser boundaries

At [Munim commit `8b2866c`](https://github.com/munimtechnologies/munim-computer-use/tree/8b2866c66c5de83e8b4d6e6bf14ca2f08eae52f5), `macos/Sources/main.swift` describes newline-delimited MCP JSON-RPC over stdio and implements `tools/list` and `tools/call`. Element refs are held in that process. `macos/Sources/AgentCursor.swift` starts a separate native overlay and exchanges cursor messages over a Unix socket. The README states its native app calls and browser calls use different backends; its browser support targets Chrome through its own integration. Reusing its native desktop capability therefore does not make it the backend for Clowdy's embedded `WebContentsView` automatically.

A shared `getApp`/`getTab` interface can delegate native app actions and embedded browser actions to different executors while sharing session rules, cursor service and presentation. Screen coordinates for a macOS overlay and CSS viewport coordinates in the current browser differ; window position, scaling, clipping, occlusion, visibility and multiple monitors need measurement. The current `browserCursor.ts` injects an SVG into the page, hides it for the model capture and shows it in the user capture; a native overlay's inclusion in each capture source must be checked. Replacing it before these checks risks changing existing behavior.

Munim's Apache-2.0 license permits reuse subject to its conditions and relevant notices. Its macOS implementation includes private SkyLight paths and an independently launched overlay app. The exact files retained, attribution, signing, distribution, permission persistence and compatibility with Clowdy's desktop lifecycle have not been established. Its published background claims are not a guarantee for every app or scenario. See [Munim source](https://github.com/munimtechnologies/munim-computer-use/blob/8b2866c66c5de83e8b4d6e6bf14ca2f08eae52f5/macos/Sources/main.swift), [cursor](https://github.com/munimtechnologies/munim-computer-use/blob/8b2866c66c5de83e8b4d6e6bf14ca2f08eae52f5/macos/Sources/AgentCursor.swift), and [license](https://github.com/munimtechnologies/munim-computer-use/blob/8b2866c66c5de83e8b4d6e6bf14ca2f08eae52f5/LICENSE), accessed 2026-12-05.

## Experiments needed before choosing details

1. With disposable Finder and embedded-browser fixtures, execute two shell calls: bind an app/tab and reference it in a later call. Check actual variable persistence, page/element identity, stale refs, cancellation, and what happens after a context or provider restart. Run two chats concurrently and verify target ownership.
2. On actual Claude Code and Codex, request a screenshot from a shell command and establish whether the model receives image pixels or only text/file paths; record a non-vision fallback and compare timeline thumbnail delivery separately. Check local and remote agent environments before assuming paths are shared.
3. Run a Munim-derived cursor over Finder and the embedded browser, including a moved window and Retina display. Compare what a user sees, model capture, and chat capture; check focus and the physical pointer separately. Repeat on Windows before claiming parity.
4. Compare a small persistent runtime prototype with a fresh-runtime/handle alternative: elapsed time, memory, cancellation, interruption and cleanup after closing the chat. Check command quoting and stdin with both real agents.

No runtime or provider was exercised during this research. Availability of native helpers, screenshots, frame handling, provider image support and behavior across operating systems remain open.
