# The checkout, the command and the running app

Primary sources checked on December 21, 2026.

## What peers foreground

- **bb** turns dev-server setup into a concrete recipe. Choose branches, start a server from each branch’s worktree, then open or share the running app. Its example includes dependency setup, per-branch port selection and hosted preview links. That makes the service and outcome legible before readers learn the interface. [bb’s dev-server guide](https://getbb.app/guides/remote-dev-servers)
- **Orca** follows one job from worktree creation to parallel agent runs, status and review. Its worktree switch restores the pane layout, and its browser has worktree-scoped tabs. The design guide shows a loop of picking an element, sending context to the agent and rechecking the page. [Orca’s first session](https://orca.dev/docs/first-session), [per-worktree browser](https://orca.dev/docs/browser/overview), [design mode](https://orca.dev/docs/browser/design-mode)
- **Conductor** calls out the practical pieces of a prepared workspace. Setup handles ignored files and dependencies, while saved actions run the app or test watcher from the active workspace. Its walkthrough connects running the project with verifying and reviewing it. [Conductor’s first workspace](https://www.conductor.build/docs/first-workspace), [project scripts](https://www.conductor.build/docs/reference/scripts), [workflow](https://www.conductor.build/docs/concepts/workflow)
- **Codex** documents shared worktree setup scripts and project actions such as starting a dev server or running tests from the integrated terminal. Its worktree guide lets users move a chat between Local and Worktree. [OpenAI’s local environments](https://learn.chatgpt.com/docs/environments/local-environment), [Git worktrees](https://learn.chatgpt.com/docs/environments/git-worktrees)
- **Claude Code Desktop** likewise shows the dev server as part of the session, with its running app in a Browser pane and an editor and terminal in reach. The scenario a viewer sees is more informative than an integrated-tools label. [Claude Code Desktop](https://code.claude.com/docs/en/desktop#preview-your-app)

## What Clowdy supports

- A Space can contain several related repositories. Its chats are grouped by checkout. Files, Terminal and Changes follow the active checkout, and the side panel can remember its selected tab and open state per worktree by default. This is a stronger idea than draft 02’s generic return-to-work phrasing. [README, A workspace built for parallel development](../../../README.md#a-workspace-built-for-parallel-development), [side panel](../../../packages/app/src/features/sidePanel/SidePanel.tsx#L42), [checkout selection](../../../packages/app/src/features/sidePanel/infoSelection.ts#L17), [terminal scope](../../../packages/app/src/features/terminal/TerminalTab.tsx#L171)
- Clowdy can copy configured local files and run setup commands when it prepares a worktree it created. The repository can share those defaults. Info lists saved commands and preview servers, supports starting and stopping them, and can add scripts from `package.json`. A launch entry can ask for arguments. Setup and launching the app are two steps, and running two dev servers simultaneously depends on how the project handles ports. [Worktree setup](../../../docs/worktree-setup.md), [README, A workspace built for parallel development](../../../README.md#a-workspace-built-for-parallel-development), [changelog, December 18 and December 6](../../../CHANGELOG.md#2026-12-18), [terminal command controls](../../../packages/app/src/features/terminal/TerminalCommands.tsx)
- The built-in browser has per-Space tabs and can show a live preview beside the conversation. The user can open a configured URL, switch viewport, mark an element or region and attach the marked screenshot and note to the chat. The annotation payload can include a selector or text where available. The checkout determines where the app runs. Browser tabs are scoped by Space. Agent-driven browser control is alpha, and a user making an annotation can demonstrate the visual feedback loop on its own. [README, Your entire project, within reach](../../../README.md#your-entire-project-within-reach), [changelog, December 4–9](../../../CHANGELOG.md#2026-12-09), [live preview](../../../packages/app/src/features/browser/BrowserPreview.tsx), [annotation payload](../../../packages/protocol/src/browserAnnotations.ts#L16)

## Editorial moves

**1. Add “Run the app from this branch.”**

“Start your saved dev command in the feature checkout and open the running app beside the agent’s chat.” Show the Car Rental worktree name and a running command in Info, then the actual app. If one frame can support only one focal point, put the branch and live preview together and use the command at the start of a clip. Give slide 19 the separate job of sending feedback.

**3. Rewrite 02 as “Open the branch. The tools are right there.”**

“Open a chat and get the files, terminal and diff for its checkout. Clowdy remembers the panel you left open.” Show two chats in the same Space with recognizable checkout names. Crop Files in one and Changes in the other. A terminal working directory can confirm that the tools follow the checkout if it stays readable.

**6. Reframe 03 as “Start with a runnable checkout.”**

“Set which local files to copy and which setup commands to run when Clowdy creates a worktree.” Use the configured filename and dependency step, with values hidden. Keep cleanup for a separate lifecycle example.

**19 can say “Show the agent which part needs fixing.”**

Show a narrow viewport with one real Car Rental element marked and the screenshot attached to the conversation. Keep this as a user annotation. A clip can show the app again after the change if a before and an after can be captured honestly.

Hosted share links, automatic port ranges, worktree-scoped browser tabs and computed CSS are specific peer examples. Capture the actual Clowdy project setup and visible scopes.
