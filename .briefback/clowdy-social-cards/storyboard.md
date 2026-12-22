# Clowdy social cards

## Draft and format

Preserved from the launch-post discussion. The founder runs four agent subscriptions across four main projects and twelve side projects, with up to five worktrees per project. The cards follow a concrete job from finding the right checkout to shipping the change. Each card has an English headline, one or two sentences and one main UI moment.

- Master format is 1080 × 1350. A future 9:16 story can reuse the same copy and crops.
- [Figma storyboard](https://www.figma.com/design/AdN1ewWP2L73pDAsp0TrgK?node-id=2-20) is in Flexbe. It holds nine earlier frames, editable headline and copy components, templates and original screenshots. The cover, delegation and question cards use captures from Car Rental. English is the target language for all public copy. The file may still have mixed-language material to inspect when design work resumes.
- This document records the expanded editorial draft. The first carousel is a ten-card selection. Other cards can carry their own theme. Figma is paused while the copy and competitive research are discussed.
- Car Rental's checkout is the available demo through-line. Slide examples are directions for future captures.

## Slide bank

| No. | Headline | Draft copy | UI moment |
| --- | --- | --- | --- |
| 01 ★ | Four subscriptions. One Clowdy. | I had four main projects, twelve side projects, and agents working across all of them. So I built one place to run the whole thing. | Worktree groups and several agents in the workspace. |
| 02 ★ | Pick up where you left off. | Switch Spaces, find the right worktree, and get back to the panel you had open. | Space switcher beside two groups, with Files open in one checkout and Changes in the other. |
| 03 | A new worktree, ready to run. | Clowdy can copy local files and run setup commands when it creates a worktree. Once the work is merged, it can clean up eligible checkouts. | Setup for `.env` and `bun install`, then the eligible worktrees in cleanup. |
| 04 ★ | Codex builds. Claude reviews. | Give agents different roles on the same job, with their own instructions, model choices, and tools. | Parent chat and the two named agent threads. |
| 05 | See what each agent is doing. | Open a delegated chat and inspect the commands, outputs, and checks behind its progress. | Agent statuses beside an expanded command result. |
| 06 ★ | The task outlives the chat. | Link the spec, research, and plan to the task. A new agent can pick up the decisions and see what’s already been verified. | One task with references, a dependency, linked chats and a verification result. |
| 07 ★ | Switch providers. Keep the conversation. | Move from Codex to Claude in the same chat. The new session can read earlier messages, and the worktree and task links stay in place. | Provider picker over a chat already in progress. |
| 08 | Teach one agent. Tell the next one once. | Clowdy can keep your preferences and project decisions in shared memory for future chats across providers. | Claude records a decision and Codex uses it in a separate chat. Headline needs a copy pass. |
| 09 ★ | Keep working when a quota runs out. | Delegate based on available subscription limits. A supported agent can wait for a recognized limit to reset and then resume. | Two provider quotas and a chat waiting for reset. |
| 10 ★ | Set up your tools once. | Share Briefback skills across supported agents. Keep your test MCP server in the one Space that needs it. | Briefback in Skills and the selected Space in MCPs. |
| 11 | Bring the agents you already use. | Use your existing accounts and subscriptions. You can also register a custom ACP agent. | Agent picker including OpenCode, Pi and Oh My Pi. |
| 12 | Make the call right in chat. | Pick an option or write your own answer. The agent continues with your decision. | Interactive question with two choices and a custom answer. |
| 13 | Send it now. Or queue it. | Steer a running agent when the plan changes. Queue, edit, or reorder instructions for after the current turn. | A busy chat with two queued messages and the Queue/Steer control. |
| 14 ★ | Decide how far agents can go. | Choose Manual, Copilot, or Autopilot. Set who reviews the work, who handles PR feedback, and when the agent can merge. | Mode picker and one delivery setting for merging after checks. |
| 15 | Write the workflow once. | Run repeatable jobs across providers, from parallel research to independent review. Completed calls are preserved if the workflow has to recover. | A short workflow script paired with its recorded execution. |
| 16 | Know when an agent needs you. | See who’s working and which chat is waiting for an answer, even while you’re in another Space. | Cross-Space activity and the macOS notch, Dynamic Island or menu bar. |
| 17 | Send the exact thing you mean. | Quote selected code or terminal output. Attach a screenshot or point the agent to a file, task, or chat. | A selection in Terminal and that selection quoted in the composer. |
| 18 ★ | Review the diff. Merge the branch. | Inspect changes and deliver from Clowdy, with GitHub and self-managed GitLab support. | Diff and Merge action, with a self-managed GitLab example available as a second crop. |
| 19 | Point at what needs fixing. | Open your dev preview, mark a specific element, and send the agent the screenshot with your feedback. | A responsive preview with an element selected and attached to chat. |
| 20 | Let an agent use your Mac. | Supported agents can interact with approved macOS apps through Clowdy’s computer-use tools. | One visible app action and its chat activity. Label Alpha. |
| 21 | Run the agent on another machine. | Work in the same chat, Files, Terminal, and Changes while the agent runs on a remote machine. Reconnect later to pick up where you left off. | Remote machine badge in the familiar workspace. Label Preview. |
| 22 | Host it yourself. | Run the collaboration backend on your own infrastructure and share Spaces and tasks with your team. | Self-hosted backend and shared Space. Label Preview. |
| 23 ★ | Try Clowdy. | Free and open source. Use the agent accounts you already have. | Clowdy wordmark and the GitHub link. |

## Editorial decisions

- Let the four subscriptions and sixteen projects establish the founder's problem. Show who is working where before getting into settings.
- Keep delegation, inspection and task handoff separate. They show assignment, live activity and durable context respectively. Use switching providers for continuity in one chat and memory for continuity across chats.
- Keep interactive questions, message timing and autonomy separate. Each has a different moment of user control.
- The catalog and one-click setup work is tracked under `CLO-838` and `CLO-839`. Chat-initiated registration is a strong later standalone card. At this draft snapshot, the changelog marks it as awaiting integration. Check again before publishing.
- Keep remote collaboration in preview and macOS computer use in alpha. Keep native mobile on the roadmap. Show the specific cross-provider capabilities Clowdy supports and carry provider limits into copy where they matter.

## Copy candidates from the competitive pass

These are options for the next edit of the carousel. The slide bank above preserves the starting draft and numbering.

| Placement | Candidate headline | Draft copy | Capture |
| --- | --- | --- | --- |
| New card after 02 | A workspace for each checkout. | Open the files, terminal, and diff for the branch you’re working on. Switch worktrees and pick up where you left off. | The same Car Rental job in two worktrees, with the branch label beside Terminal or Changes. Keep any browser tabs out of the worktree-scoping claim. |
| New card before 18 | See what passed before you merge. | Read the independent review and the actual check results on the task. Then open Changes to review the diff. | A reviewer’s real finding, the check run after the fix and the branch diff. Keep the details from one actual change. |
| Pair with 19 | Run the app from this branch. | Start the project's dev server from the worktree and open its running app beside the chat. | A configured command and its preview URL. Follow it with the existing annotation card. In a shorter carousel, use both moments on one card under “Start the app. Point at the problem.” The browser feature is in alpha. |
| Rewrite 16 | Jump straight to the chat that needs you. | See which agent is waiting for an answer across your Spaces. Open that chat from the activity list or your macOS activity indicator. | A named chat waiting on a decision paired with that exact question in the chat. |
| Rewrite 08 | Teach one agent. The next one remembers. | Save a project decision in Clowdy memory. It stays available when you open a new chat with another supported provider. | Show the actual decision in Memory and the next agent applying it. |

For the first carousel, audition the workspace and review-evidence cards against the existing cuts. The useful narrative is one change with a brief, a decision, a working preview, review and delivery. Keep the quota story as an alternate opener for readers already paying for several agents.

## Source notes

- [README feature overview](../../README.md) and [feature changelog](../../CHANGELOG.md) for capabilities and release status.
- [Competitive language research](research/index.md) for proposed additions and evidence. Keep the starting draft here so those proposals can be evaluated against it.
