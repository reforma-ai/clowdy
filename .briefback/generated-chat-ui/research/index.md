# Generated previews in chat

Research snapshot: 2026-12-30. Clowdy revision `6c8c7b0d2`.

The first release now targets declarative widgets. See [OpenDIL research](opendil.md) and the [delivery plan](../plan.md) for `CLO-1164`. The HTML preview investigation below remains a reference for freeform prototypes.

Can a Clowdy agent draw an SVG, show a wireframe, or put a working prototype directly inside its answer? A previewable Markdown block for self-contained SVG or HTML is the smallest way to cover freeform output. The existing agent generates the source, the chat keeps it in the transcript, and the shared renderer presents it in place. OpenAI credentials, a second model, and a project dev server are unnecessary for this design.

The [BB Generative UI follow-up](bb-generative-ui.md) covers a fuller approach from an existing Apache-2.0 plugin. BB combines a declarative component renderer with sandboxed HTML apps. The plugin's compiler and evaluator run independently of BB, while its renderers and integrations need a host adapter. The follow-up compares reuse options and records a standalone probe.

## What OpenAI exposes

ChatGPT documents in-chat previews for HTML, React, SVG, Mermaid, and Vega or Vega-Lite. Its code blocks can toggle between source and preview. OpenAI also documents interactive visual explanations in ChatGPT. The public Responses API documents model output and tools, including schema-constrained output. I found no documented endpoint or embeddable renderer for ChatGPT's native generated previews in the public references reviewed. [ChatGPT code blocks](https://help.openai.com/en/articles/20001246-working-with-writing-blocks-and-code-blocks-in-chatgpt), [Interactive visual explanations](https://openai.com/index/new-ways-to-learn-math-and-science-in-chatgpt/), [Responses API reference](https://developers.openai.com/api/reference/resources/responses/methods/create)

## What Clowdy can reuse

- `packages/app/src/stream/AssistantMessage.tsx` sends assistant text to streaming Markdown. The code renderer in `packages/app/src/stream/markdown/components/CodeBlock.tsx` already makes Mermaid a special case with a diagram and source toggle. HTML and SVG fences currently take the regular code path. The Mermaid renderer displays its SVG as an image. That is a precedent for static SVG display without mounting its markup in the chat document.
- `packages/app/src/stream/OptionPreviews.tsx` and `optionPreview.ts` already generate static HTML thumbnails and expanded interactive mockups for `ask_user`. They provide theme colors, optional local Tailwind compilation, and height measurement. The interactive iframe is currently tied to a question dialog. A preview in an answer should share the rendering pieces and have its own lifecycle, without creating a question or pausing the run.
- `packages/protocol/src/previewFrame.ts` defines the existing interactive preview page and policy. Electron and the hosted web workspace serve it through `apps/desktop/src/main/protocol.ts` and `apps/daemon/src/backend/web.ts`. Mobile provides `apps/mobile/src/public/preview-frame.html` and selects it through its platform bridge. The main chat renderer is shared. The frame paths and policy still need to be checked in each runtime before release.
- `apps/daemon/src/runs/writer.ts` writes assistant text to durable stream items. Storing explicitly marked preview source inside that text uses the existing history and transport, including when the agent runs on another device. Existing clients can fall back to displaying source. A dedicated tool or attachment can be added if previews need independent revisions, large assets, or a place in Outputs. The current `chat.share-image` tool accepts raster image files and follows its own lifecycle (`apps/daemon/src/runs/chat-tools.ts`).

## First release

1. Give the agents an explicit way to mark a self-contained SVG or HTML preview in an answer. Use a distinct fence label so an ordinary HTML example stays a code block. Keep the generation instructions short and include a few strong examples with responsive layouts, theme tokens, and clear interactive controls. Use Mermaid for conventional graphs and diagrams when it fits.
2. Render completed preview blocks in the answer with a static first view, source, and an expand control. Use image context for SVG and a script-free isolated preview for HTML. Keep malformed, oversized, and incomplete content as source. Keep unfinished code from executing while a response is streaming.
3. Offer explicit activation in the block for local interaction, such as switching between screens or adjusting a slider. Keep generated scripts inside an opaque-origin sandbox without app APIs or credentials. Restrict external resources and navigation, bound the iframe size, and keep communication limited to presentation events. Treat the existing preview policy as a starting point. Its own source records isolation limits, and the native webviews need real-runtime verification before broader use. [MDN iframe sandbox](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/iframe)

Acceptance examples:

- “Draw the agent-to-daemon-to-device flow as an SVG.” An SVG appears inline with source available. It survives reopening the chat and works without external assets.
- “Show a settings redesign with a sidebar and compact navigation. Let me switch layouts.” The chat shows the mockup inline and the activated preview switches between variants without contacting the agent.
- “Build a seven-day usage simulator with a daily-limit slider.” The chart updates locally when the slider moves. Reopening the chat restores the source and preview with the widget's initial state.

Check both a workspace connected to its own daemon and one connected to a remote daemon. Verify history, interruption during generation, multiple blocks in one answer, narrow widths, both themes, keyboard focus, and source fallback. Use real desktop and browser checks for navigation, content isolation, and browser resource requests. Check the same boundary on iOS and Android before enabling scripted previews there. On platforms without a verified live runtime, the preview can still show its static view and source.

## Alternatives

| Option | Use in Clowdy |
| --- | --- |
| CopilotKit Open Generative UI | Closest runnable reference for generating arbitrary HTML/CSS/JS into a sandboxed chat surface. The documented integration uses CopilotKit's runtime and chat activity renderer. It is useful as a reference for prompting, streaming, and the preview UI. [Open Generative UI](https://docs.copilotkit.ai/generative-ui/open-generative-ui) |
| ChatKit widgets, json-render, A2UI | Good fit for forms and dashboards assembled from approved components. Clowdy could use this approach for native-looking task views or approved application actions. Freeform drawing and layout would still need a renderer outside the catalog. [ChatKit widgets](https://developers.openai.com/api/docs/guides/chatkit-widgets) [json-render](https://json-render.dev/docs) [A2UI](https://a2ui.org/guides/client-integration/) |
| MCP Apps | Appropriate when an installed MCP server publishes its own interactive UI. A host negotiates the extension, loads a `ui://` resource declared by a tool, and mediates app requests. Implementing the host is a separate effort from rendering an agent's generated answer. [MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview) [OpenAI quickstart](https://developers.openai.com/plugins/build/app-quickstart) |

## Baseline and open decisions

- Existing checks passed at the revision above. These covered question preview rendering (`OptionPreviews.test.tsx`, 11 tests), the Mermaid source fallback (`Markdown.test.tsx`, one test), and the desktop and hosted `/preview-frame` policies (`protocol.test.ts` and `backend-web.test.ts`, one test each). The question preview tests simulate iframe messages in Happy DOM, which skips loading the frame. The policy tests check configuration, not browser enforcement.
- The proposal assumes prototype interactions are local and ephemeral. Sending a selection to the agent or changing Clowdy data would need an explicit action contract that checks what the caller may do.
- The first preview format is intentionally self-contained. Asset upload, React compilation and dependencies, progressive rendering while generating, and export can be evaluated when requests require them.
- This is a source and documentation investigation. It does not include a new renderer, comparison of generated quality across models, or live validation of sandbox isolation.
