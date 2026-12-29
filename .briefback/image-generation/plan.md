# Image generation from any agent

> Keep this plan current during implementation.
> Check off outcomes as they are completed.
> Mark a stage complete when its outcome, review, and required stage checks pass.
> Record scope changes, review findings, and check evidence as work progresses.
> Record final integrated verification and delivery for the feature.

**Goal:** An agent of any provider can generate and edit images, and the chat shows them natively.
**Approach:** Agents without an image tool get `clowdy image generate`. The daemon runs the chosen provider's CLI once, headless, and writes its own image item to the chat, as `computer_js` does. Settings choose the provider and one fallback. Every generated image is also a chat output that opens in the image viewer.
**Feature task:** `CLO-1056`
**Research and specs:** `.briefback/image-generation/research/index.md`, `.briefback/chat-outputs/plan.md`

**Decisions** (confirmed by the user on 2026-12-27)

- The default is Automatic: the first provider that is ready and signed in, in the order Codex, Antigravity, Cursor. The chosen fallback is asked first only when no other is ready, so it stays a second try.
- One fallback the user picks, or None. It runs when the first provider is signed out, out of limits, fails or times out. A refusal of the content does not go to another provider. The card names the provider that made the image.
- An agent that can generate images itself uses its own tool. The setting covers the others, such as Claude.
- The image stays in the chat. The agent saves a file into the project only when the task needs one.
- The first version has editing and reference images, up to 4 variants, and the native card for the image tools of Cursor and Antigravity.
- Every generated image is in the Outputs of the chat. A click on it opens the image preview, not the Files tab.

**Assumptions**

- A headless run, not a thread: 18 to 38 s in the research runs, with nothing extra in the sidebar.
- Settings also have Off, so a user can stop prompts from going to another provider.
- Automatic with a fallback uses the fallback when the automatic choice fails.
- An image file that an agent added to Outputs by path opens in the same preview.
- Grok is added once it can be tested with a signed-in account.
- Outputs lists the newest 100 images of a chat, counted apart from files and links. Older ones stay in the conversation.
- An image output belongs to the root chat, as other outputs do. A saved copy is a detail of the same output, not a second row.

**Reuse:** `runRecipe` and `Provider` (`apps/daemon/src/providers/`), `appendItem`, `updateItem`, `prepareToolImages`, `replaceToolImages`, `ImageGenerationCard`, `Lightbox`, `requestPreview`, `ChatTitlesRow` as the pattern of the setting.

## Contract

Types are in `packages/protocol/src` and are committed before the stages start.

- `AgentInfo.imageGeneration` (`{ edits?, choice }`) is on every agent that can generate for others. `choice` is `ImageGenerationChoice`.
- Command `agents.setImageGeneration { choice }`, admitted since contract revision 3.
- Tool `image_generate`, command `clowdy image generate <prompt>`, in the `images` delegation category.
- `GET .../chats/:id/outputs` answers `{ outputs: ChatOutput[], images: ChatImageOutput[] }`. An older daemon leaves `images` out. `DELETE` with `id` removes either. Both announce `chat.outputs.changed`.
- The stream item is a `tool` body named `image_generation`:
  - `input`: `{ prompt: string, count: number, edits?: true, provider?: string, providerName?: string, fallbackFrom?: string }`. `provider` is an agent ID, set when a provider starts and changed if the fallback takes over. `fallbackFrom` is the name of the provider that failed.
  - `state`, `images` and `error` as on any tool item. `error` is one plain sentence for the user.
- A native image tool of an agent gets a name that `isImageGenerationTool` matches, with `prompt` or `description` in its input. The daemon normalizes the names, so the app has one rule.

## Out of scope

- Grok, OpenAI or other API keys, video, masks, a gallery across chats, generation started by the user without an agent.

## Stage 1 — Generate and edit images in the daemon

**Depends on:** None.
**Stage task:** `CLO-1057`

**This stage:** The daemon learns to generate images through Codex, Antigravity and Cursor, offers that to agents that cannot, keeps the choice and the fallback, and records every generated image as an output of the chat, those from native image tools included.

- [x] Complete
  - [x] Image capability on `Provider` with Codex, Antigravity and Cursor, isolated from the user's configuration as far as each CLI allows
  - [x] Choice stored in `agents.json`, exposed on `AgentInfo`, and set by command
  - [x] `image_generate` with reference images, aspect, variants, save path, fallback and cancellation
  - [x] Native image tools of Cursor and Antigravity normalized in the ACP mapping
  - [x] Image outputs stored, listed and removed
  - [x] Agent guidance in the system skills

**Files**

- `apps/daemon/src/providers/` — the capability and the three providers
- `apps/daemon/src/runs/image-tools.ts` — create: the tool and its stream item, a domain of its own beside `browser-tools.ts`
- `apps/daemon/src/runs/tools.ts`, `engine/acp/registry.ts`, `engine/acp/mapper*.ts`, `commands/agents.ts`, `runs/writer.ts`, `domain/chatOutputs.ts`, `db/`, `http/routes.ts`, `cli/`
- `packages/system-skills/`

**Done when:** a Claude run in a disposable daemon generates an image through Codex and the item, the image bytes and the output are readable over HTTP.
**Verify:** focused `bun test` files, daemon lint and typecheck, and one real run per provider.
**Evidence:** branch merged in `3377a91ee`. Focused tests, lint and types pass. Real runs in a disposable daemon: Claude through Codex, a Cursor edit, Antigravity, and the native image tools of Cursor and Antigravity.

## Stage 2 — Settings, cards and output previews

**Depends on:** None (the contract above).
**Stage task:** `CLO-1058`

**This stage:** The app gives the user the choice of provider and fallback, draws generated images of any agent in the existing card with the provider's name, and lists them in Outputs with a preview on click.

- [x] Complete
  - [x] Image provider and Fallback in Settings > Chat, with unavailable states, search and translations
  - [x] The card names the provider and says when the fallback was used
  - [x] The shell row of `clowdy image generate` is not drawn beside the card
  - [x] Outputs lists images with a thumbnail, opens the preview with a gallery, and removes them
  - [x] Image files in Outputs open in the preview
  - [x] Fixtures, changelog and README

**Files**

- `packages/app/src/features/settings/`, `packages/app/src/stream/`, `packages/app/src/features/chats/SummaryOutputs.tsx`, `useChatOutputs.ts`, `packages/app/src/daemon/`, `packages/i18n/`
- `CHANGELOG.md`, `README.md`

**Done when:** in the fixture renderer the settings, the card states and the preview from Outputs work at narrow and wide widths in both themes.
**Verify:** focused Vitest files, app lint and typecheck, screenshots.
**Evidence:** branch merged in `8fadc3ff2`, narrow width fixed in `87457b0a4`. Focused tests, lint, types and screenshots in both themes pass.

## Integrated verification and delivery

**Verify:** typecheck and lint of `protocol`, `daemon` and `app`, the affected suites, an independent review, and one end-to-end run in a disposable copy of the app: a Claude chat generates an image, the fallback takes over from a failing provider, and Outputs opens the preview.
**Delivery:** merge into `clowdy/dev`, then follow the chat's delivery setting.

**Evidence**

- End to end in a disposable copy with the real UI: a Claude chat made an image through Codex from a plain request, then changed it. A Cursor stand-in failed on purpose, Codex took over, and the card said so. Both images are in Outputs, and a click opens the preview with the gallery.
- Independent review: 7 findings. Fixed in `4684586e1`: Codex folders of other conversations, a save through a swapped folder, a chosen provider that is gone, pairing of a command with its card, a stop while saving, images past the limit. Kept by decision: Automatic asks the chosen fallback last (`23e849a7d`).
- The images table is migration 80: 79 belongs to the followed CI runs.

**Not verified:** Grok, a real refusal or usage limit (fake programs only), Windows, remote devices and hosted runs.
