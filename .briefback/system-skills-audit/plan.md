# System skill audit

Feature: CLO-1299

## Verify placement and runtime contracts (CLO-1300)

- [x] Review the seven bundled skills in parallel and trace how root chats, threads, and workflow workers receive their instructions.
- [x] Record confirmed differences between the guidance and current settings, tools, or runtime behavior.

## Resolve conflicting guidance (CLO-1301)

- [x] Keep rules that apply across chat modes at the entry point. Put decision, delivery, and domain details with the procedures that use them.
- [x] Correct confirmed contract drift. Tell agents how to validate consequential assumptions, act on contrary evidence, and keep authority with the user or parent chat.
- [x] Validate the skill files and run focused daemon checks for the affected contracts.

## Findings and decisions

| Area | Evidence and correction |
| --- | --- |
| Grill and settings | The daemon routes `orchestrate` in every root chat and supplies updated policy during a session. `ask_user` follows the Grill setting. Keep the entry rule in `orchestrate/SKILL.md` and question mechanics and UI mockups in its Grill reference. Remove the Safe/Full qualifications from shared rules. |
| Judgment | The base chat prompt keeps the evidence rule active with the entry skill disabled. The skill explains how to act on contrary evidence. Threads report invalidated assumptions and leave the decision with their parent. Native sub-agents and workflow workers need the relevant constraints and evidence expectations in their briefs. |
| Delivery and CI | Delivery prompts define the protected-target fallback per policy. The live CI card and the notification policy are separate. Keep the instructions in the Git reference and point to it from the entry skill. |
| Workflow resume | `workflows/runner.ts` reuses the unchanged successful prefix. After the first divergence all later calls run live. Use one canonical explanation in the workflow runs reference. |
| Servers | Renderer tests exercise remote daemons. Launch entries run on the selected daemon, and opening an address depends on reachability. Clowdy-specific entries can require creating a launch file even when the Claude Desktop file exists. |
| Memory and previews | Memory writes default to Space when available. Specify intended scope early. An HTML option preview must be a standalone fragment or fence. Put the requirement in the existing HTML preview guide. |
| Computer use and self-hosting | The catalog omits computer-use because its prompt routes discovery. Route macOS app interaction alongside web interaction. Match self-hosting isolation to what the running instance actually consumes. |

## Verification

Implementation: `d1a79fdae` (`fix(skills): align guidance with runtime policy`). The earlier move of UI mockups into Grill is `f6fdbc30c`.

- Two independent reviewers checked the candidate against runtime contracts. Follow-up fixes covered launch file examples, memory scope selection, workflow worker loading, and Grill auto-answers.
- `bun run --cwd packages/system-skills test` validated all seven skills.
- From `apps/daemon`, `bun test test/orchestration.test.ts test/browser-disabled.test.ts test/skills-vocabulary.test.ts test/servers-skill.test.ts test/workflows-skill.test.ts --timeout 20000` passed 54 tests.
- Biome checked the three changed TypeScript files, and `git diff --check` passed. The running app and its installed skills were left in place.
