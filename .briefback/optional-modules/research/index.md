# Optional modules

What can people turn off in Clowdy without losing access to their work? This is a source and test inventory of the current app. It covers built-in feature visibility and runtime switches, with a short look at how the same work could prepare for extensions.

## Findings

- A single **Settings → Modules** page can bring existing switches together. Info already supports individual section visibility. The Browser switch enforces a device policy and has a different effect from hiding a tab. Existing preference stores can remain the source of truth for both.
- The safest first candidates are **Info sections, the provider usage indicator and prompt suggestions**. Info has the settings already. The usage indicator can be hidden in the app header. Prompt suggestions already have a provider setting on supported agents, so a Modules page can expose the existing control where available.
- **Side Chats** are a good first larger candidate once existing conversations have an accessible route. The regular chat tree filters side chats, and notifications can send the user back to the floating or docked panel. An existing side chat can be waiting for a question or permission decision.
- **Terminal, Files, Docs and Changes** can lose their permanent panel entries once their links and actions have a useful destination. **Tasks, agent threads and workflows** need separate treatment because they are part of how Clowdy manages work in progress.
- A small catalog of built-ins can capture each feature's scope, availability, entry points and behavior when off. If that boundary proves useful, the first custom module could be a read-only Info section with a versioned data contract.

## Research notes

- [BB's extension surface and first-party plugins](bb-plugin-surface.md)
- [Clowdy's migration candidates and host boundaries](built-in-plugin-migration.md)
- [Feature inventory and extension boundaries](module-inventory.md)
- [Side Chats and access to existing work](side-chats.md)
- [Earlier feasibility probe for user-authored Info cards](custom-info-modules.md)

The BB comparison and migration map cover a wider product scope than the Info card probe. They examine replaceable app surfaces, service and agent extensions, and built-in modules that could exercise the same registration contracts as extensions.

## Evidence

Reviewed application, daemon and protocol source at `96abeed9f` with a clean starting checkout. Ran the following existing tests against that revision on macOS.

| Working directory | Command | Result |
| --- | --- | --- |
| `packages/app` | `bun run test src/features/sidePanel/browserOff.test.tsx src/features/sidePanel/panelOrder.test.ts src/features/sideChats/FloatingSideChats.test.tsx src/features/sideChats/MultiDeviceAsk.test.tsx` | 21 passed across four files, exit 0 |
| `apps/daemon` | `bun test test/browser-settings.test.ts --timeout 20000` | 6 passed, exit 0 |
| `apps/daemon` | `bun test test/chat-side.test.ts --timeout 20000` | 1 passed, exit 0 |

The tests exercise existing Browser and Ask behavior. Proposed switches and fallback routes have no implementation in this research. Live Electron, Windows, mobile and real remote connections were outside this check. The inventory covers representative app surfaces and dependencies. It leaves a full audit of Files, Docs, Changes and app-wide dynamic entry points to the affected change.

## Open product choices

- Decide whether layout choices should follow an account or stay with a device. Existing account preferences already cover panel order and Info sections. Device availability and policies such as Browser stay with the device or transport that provides them.
- Decide how a disabled Side Chats surface should expose earlier conversations. A dedicated history view and direct navigation to an existing chat are both plausible. Decide which actions stay available there while new side chat creation is disabled.
- Decide whether removing a tool from navigation should preserve one-off opening from a link or redirect to another viewer. This matters before offering stronger wording than hiding a panel tab.
