# Feature changelog

Major product additions by date, newest first. Dates describe implementation milestones rather than desktop shell releases. Features awaiting integration are marked accordingly. Preview features may have platform or deployment limitations; availability in the latest installer can differ. Routine fixes, styling changes and internal refactors are omitted.

## 2027-01-02

- **Automations** in a Cloud Space: set up work that agents do on a shared device by hand or on a schedule. Start from Fix a bug, which takes a task with your label to a reviewed pull request, from Scheduled upkeep or from an empty one, edit the steps and lanes as a graph, and see every run with its states, chats, logs, cost and pull requests. An automation can also start when a task of the board begins to fit its conditions: status, labels, priority, and people or AI roles it is assigned to. With GitHub connected in Settings → Organization, a pull request that opens or a tag such as `@clowdy-app` in its comments can start one too, and the agent can reply there. **Review a PR** is ready for that: it comments on each new pull request in one chat and pushes a fix when the team asks. Tags and failed checks of a pull request that a run opened go back to its chat. A run about a task opens it, and the task lists its runs. Runs that wait for a person are counted on the Automations button under the chat list, and their chats stay out of the chat list. Whoever started a run gets a push when it asks something, stops or fails, and can answer at once, also while the device is offline: the answer arrives when it is back. Describe an automation in a chat, or open a chat beside its graph, and an agent writes the change. The chat shows a card with what changed, and nothing starts until an administrator confirms it there or on the graph (awaiting integration).
- AI roles belong to an Organization. Its administrators edit them in Settings → Organizations, members read them, and every device uses them in the Spaces of that Organization, also offline. The roles of your devices move to your Personal organization by themselves. A team Organization starts with the built-in roles and can copy others from an Organization you administer (awaiting integration).
- A task can have several assignees: people and the AI roles an Organization allows on tasks, in one list. Filter the board by any of them, and see a small stack on each card. Who left and a role that was removed stays on the task by name (awaiting integration).
- **Need your attention** lists the automation runs that wait for you or failed in all your Spaces next to the chats, and phones get that list with its count on every view. A notification about a run opens the run (awaiting integration).
- Organization administrators see whether a shared device is ready for automations in Settings → Organization → Devices: its agents, Git access and pull request account, what is missing and who can fix it. Agents read the same with `clowdy automation devices`. Everyone with access to a Space can open and answer the chats Cloud will start there as the Automations account (awaiting integration).
- Automations can work with GitHub through the GitHub App of the Organization: where an administrator allowed the repository of a folder (the folder of a Space → Edit → GitHub access for automations), its clone, pushes, pull requests, comments and merges need nobody signed in to GitHub on the device. The device check and each run say which access is used (awaiting integration).
- Ask Clowdy to publish a website through Flexbe or Reforma.ai. Clowdy can help connect the publishing service and share the live address after you ask to publish.

- Use **Stash changes** in Source Control to set aside a branch's uncommitted work without switching branches. Right-click selected rows to stash individual files. Open **Stashed changes** to review, restore or delete the snapshot.

- Authorize OAuth HTTP MCP servers directly from a durable **Sign in** card in the chat stream (shown automatically after `mcp_register` or on demand via `mcp_sign_in` for existing, organization-shared, repository, or expired servers). Completing browser sign-in settles matching pending cards and automatically continues the chat so the next turn loads the connected MCP tools.

- Approve `sudo` commands from coding agents and Linux installers (**Install browser**, Settings → Tools, and Providers) through a global password dialog across desktop, web, and mobile on local, SSH, and Cloud-relayed devices, with verified optional in-RAM session caching and direct daemon execution so passwords never enter agent processes or SQLite. On Linux hosts installed as `root`, `scripts/install.sh` now offers to create a non-root `clowdy` user automatically with a root-owned CLI wrapper and optional `sudo` password setup.

- Use a device's overflow menu to open its settings. Change the name, sleep mode, database maintenance and organization access in one window. The Security tab on supported Linux devices limits new agent sessions to their Space and chosen paths, with separate access to Clowdy, selected local model ports or the device network.

- Replace an unencrypted device SSH key in Settings → Security after confirming the file path. Copy the new public key from the card and revoke the old key on your Git servers.

- New chats can automatically pick the agent with the most available quota, using the last model you chose from each agent.

- Clowdy asks a waiting agent to check a command once it has been in the background for 15 minutes. The agent can stop stalled work or explain why the command should keep running.

## 2027-01-01

- Built-in system skills now include structured research, design-tree grill rounds, staged planning, code review, and handoff directly inside `clowdy:orchestrate` (storing active work in `.clowdy/work/` and durable docs and domain maps in `.clowdy/docs/`), plus toggleable `clowdy:testing` (test quality, boundary mocking, and TDD) and `clowdy:document` (Diátaxis documentation and living domain maps) skills in Settings → Skills. The external Briefback installer card and endpoints have been removed while keeping passive `.briefback/` folder visibility alongside other specification formats (awaiting integration).
- Remove the separate Docs panel tab, Quick Search Docs tab (`Cmd+Shift+D`) and `@` Documents group. Top-level doc dot-folders (`.briefback`, `.clowdy`, `.specify`, `.kiro`) now stay visible in the Files tree and appear directly in Files search and `@` mentions (awaiting integration).
- Start a new chat from a local shell and receive the result as JSON or stream its events as JSON Lines. **Settings → About → Install CLI** adds the command to PATH on macOS and Windows, where it can start the daemon after a reboot without opening a window (awaiting integration and desktop host verification, needs a new desktop installer).
- Run a Clowdy chat in the background from the local CLI, check its status, collect its reply from another process, and continue the same chat with a follow-up (awaiting integration).
- Follow GitHub Actions releases and checks in the chat by workflow run. The card shows a summary of each run, keeps per-job progress for a single workflow, and opens an interactive dependency graph with reusable workflows, live job steps and failure details on wide and compact screens (awaiting integration).
- Narrow the desktop window down to 768px (the chat list moves to an overlay below 960px while keeping the desktop shell and side rail). Phones get Terminal and file editing with a Save button, while Browser stays on tablets and wider screens (awaiting integration, the narrower window needs a new desktop shell).
- Preview HTML files right inside the Files tab with a Source / Preview toggle (interactive and sandboxed across desktop, remote, web and mobile), and open HTML, image and PDF files from remote devices directly in the built-in Browser tab through a confined loopback preview server, including pasted `file://` paths in remote Browser address bars (awaiting integration).
- Set device-wide and per-provider concurrency in Settings → Delegation → Limits. New defaults allow 12 simultaneous turns per device and 6 per provider. Changes apply while chats are running (awaiting integration).
- Each non-personal Organization now includes a built-in **Automations** service account. Shared devices default to **Automations only** instead of Only me, drop the **Admins only** mode across devices and Organization MCP servers, and let administrators toggle Automations independently under **All members** and **Selected members** (awaiting integration).
- Share hardware-backed SSH keys from iPhone, iPad and Android in Settings → Security: generate non-exportable ECDSA P-256 keys inside Secure Enclave or Android Keystore (preferring StrongBox), copy or share the public key, and approve remote Linux SSH logins and Git signatures with Face ID, Touch ID or Android biometrics, including push-to-wake over the existing notification pipeline when the app is in the background. Shared key rows on Mac also gain one-click Copy public key for cross-device parity (awaiting integration and device verification).
- Download files and images from remote devices on mobile, web and desktop through menus across Files, Docs, chat file links, Changes, Outputs and the image Lightbox. Machine owners can also download linked files from their home and system temp folders without weakening access limits for other Space members (awaiting integration).

## 2026-12-31

- Agents on repositories using the Clowdy GitHub App can list pull requests (`clowdy git pr-list`), merge open pull requests (`clowdy git pr-merge`) when authorized by shell approval or Merge when ready, and trigger `workflow_dispatch` GitHub Actions runs (`clowdy git workflow-run`) without needing `gh` signed in (awaiting integration).
- Open a folder or worktree to see chats that need attention, running work, and Git and pull request status for that checkout. Start a new chat from the overview or jump straight to the work that needs you (awaiting integration).
- **Merge when ready** in Full Autopilot can use the Clowdy GitHub App connection for a linked PR. A Team installation needs an administrator to allow merges for the repository, and GitHub checks the reviewed commit and the branch rules before merging (awaiting integration).
- Customize Clowdy's color scheme in Settings → Appearance: pick Reforma or curated Light and Dark VS Code presets independently (including separate Light and Dark choices in System mode) with synced chat and editor syntax highlighting, auto-tuned window translucency and a translucency slider on desktop, one account-synced custom Light and Dark slot with Accent, Background and Contrast controls, and copy/paste theme strings (awaiting integration).
- Installed mobile Home Screen PWAs on iPhone, iPad and Android can receive background Web Push notifications for agent activity, open the tapped chat, and clear read notifications when active. Regular browser tabs never register background push and show Home Screen install steps alongside a link to the mobile app in Settings → Notifications. Servers auto-generate and persist their VAPID keys in the database with optional environment overrides (awaiting integration).
- See developer tools for each device in Settings, install missing tools or ignore them, and install a missing tool from a failed worktree setup card before it retries the same message automatically. The list covers languages (Ruby, PHP and .NET included), package managers, source control, utilities and mobile development: Xcode, CocoaPods, the Android SDK and Flutter (awaiting integration).
- Android chat notifications show a colored status icon, a short status and the Space name, including notifications shown while the app is running. They disappear when their chat is read or no longer needs attention (awaiting integration, needs a new Android build and server update).
- Managed Linux servers prepare manual and automatic updates while chats are active. The server switches to the verified release when it can restart safely, and **Update server** shows when a release is waiting (awaiting integration).
- A device with no name and email in Git can commit, merge and pull right away: the commits carry the name of your connected GitHub account, or of your Clowdy account. **Commit author** in Settings → Source control shows who that is and lets you change it (awaiting integration).
- See how a chat's worktree is prepared, step by step, in a card with the time each step took. When the setup fails, the card says why, **Try again** runs it for the same message, and **Continue anyway** starts the agent without the setup command that failed (awaiting integration).
- Maintainers can promote a tested revision to Stable through one release PR. The PR lists the mobile builds and whether Desktop needs OTA or new installers. Cloud Preview and Canary build from main (awaiting integration).
- **Background updates** pull from origin and merge the base into clean, idle checkouts whenever Git can do so without conflicts. With Sync enabled, they also send commits to existing non-default branches on origin. If only the base merge conflicts, a safe push can still go ahead (awaiting integration).

- Signing in to a provider, GitHub or GitLab opens a window with numbered steps: open the page, copy or paste the code, done. The message box and the usage popover open it in place, without a trip to Settings.
- Grok Build runs on version 2, with its own account and usage readings.
- The Cursor agent is no longer supported: it is gone from Providers, the model picker, image generation and Git text. A chat that ran on it still opens, but takes no new messages. Opening folders and files in the Cursor editor works as before.
- Clowdy for Android can receive push notifications while the app is closed. When a chat finishes, fails or needs an answer and stays unread for about 30 seconds, Clowdy Cloud sends its title to your phone, and a tap opens the chat. iPhone and iPad follow once their TestFlight release is set up. Self-hosted servers keep notifications while the app is running.
- On a wide phone or unfolded foldable, open tools from a rail on the right and see both panes of Changes, Files, Docs and Tasks wherever they fit. A short landscape chat shows the conversation and message box side by side.

## 2026-12-30

- Choose how a single message reaches a working agent: right-click Send, or hold it on a phone, and pick **Steer** or **Add to queue**. Enter keeps the way set in Settings → Chat (awaiting integration).
- Clowdy for Android, iPhone and iPad delivers chat activity through system notifications while the app is running. The app asks for permission on first launch, and Settings → Notifications shows its state. Tap a notification to open the chat.
- New worktrees always fetch fresh commits from `origin` before branching, even when starting from a local branch such as `main`, and Sync, Update and worktree creation fast-forward clean, idle checkouts of the default branch automatically. **Smart mode** now runs in the daemon across all your devices inside the unified **Sync** card in Settings → Source Control, paired with a configurable **Background updates** schedule (every hour by default) that keeps clean, idle main checkouts and worktrees up to date from their base whenever there are no conflicts (awaiting integration).
- One unified mobile app on Android, iPhone and iPad supports Stable and Canary Mobile Web OTA channel switching. Canary publishes web bundles from `main` without rebuilding the native shell (awaiting integration).
- Clowdy for Android can check for a newer APK in Settings, verify the download and open Android's installer to update a sideloaded copy (Android preview).
- Changes to the mobile app and its shared packages on `main` can publish a signed Android APK to the mobile GitHub prerelease and upload the matching iPhone and iPad build to TestFlight (Android preview, with TestFlight signing pending).
- Run a command an agent suggests with one click: the play button on its block opens the Terminal tab in the chat's folder or worktree and runs it there. The terminal stays open, and the next command runs in it too. The agent decides which commands get the button (awaiting integration).
- See what changed right in the pull request: when an agent already has screenshots of an interface change, it puts them in the description on GitHub. It needs GitHub CLI 2.99 or newer (awaiting integration).
- See what your agents have done in Settings → Usage: tokens, cost at API prices, chats, messages, agent runs and worktrees as charts for a day, a week, a month, 12 months or all time, with the models and Spaces behind them. Arrows go to earlier periods, and a click on a bar counts that day, week or month alone. The numbers add up all your devices. The server your devices are connected to, Clowdy Cloud or your own, keeps them for devices that are offline or removed: only dates, agents, models, counts and the IDs of its Spaces are sent, and a switch on the page stops it and deletes them. Work from before the 18 December 2026 build was not counted (awaiting integration).
- Generative UI in chat: agents can draw interactive cards, tables, charts and custom live HTML previews right inside their answers (with an expand modal for wide mockups) and embed local workspace or temporary images directly in chat Markdown with Lightbox viewing. Visual option cards in `ask_user` also render live script-drawn previews immediately instead of showing blank cards until opened. Widgets appear as answers stream, reopen from chat history, and Settings → Chat can turn them off for your account (awaiting integration, desktop needs a new installer).

## 2026-12-29

- Clowdy for iPhone, iPad and Android enters development preview with a bundled workspace UI, iPad adaptive layout, Clowdy Cloud and self-hosted sign-in, native networking, secure credential storage, iOS/iPadOS and Android Capacitor projects and system sharing (awaiting device verification).
- Deliver work from a device somebody shared with you, without its owner: push, pull, Sync, merge, open pull requests and re-run CI, also when the device has only the Clowdy GitHub App. Your commits carry the name and email of your Clowdy account, from the Commit button, the agent and the terminal. Agents type plain `git push`, `git pull` and `git fetch` in a repository that uses the App and never see its credential, and open pull requests with `clowdy git pr-create`. Older devices ask for an update.
- Choose when a conversation is compacted: **Auto-compact at** in Settings → Providers sets it from 200K to 1M tokens for Claude Code, Codex and Antigravity, and **Auto** leaves it to the agent. Claude Code starts at 500K. It replaces the 1M-token context switch of Claude Code.
- Open screenshots an agent shares in the built-in image viewer from the conversation or its **Outputs** while the original file is available.
- Share HTTP and stdio MCP servers across an Organization or a specific Organization Space through Settings → Agents → MCPs and Settings → Organizations → [Org] → MCP servers. Organization administrators manage access using the shared resource access picker (Admins only, All members, or Selected members) with AES-256-GCM write-only encrypted static secrets on the backend, while OAuth 2.1 sign-in stays personal and isolated per user on shared devices. Members see inherited Organization MCPs inside Space settings and can switch any shared MCP on or off for their own account.
- Merge a pull request and the chat goes on by itself: Clowdy wakes its agent once, when the release, deploy or other CI that the merge started has ended, or soon after a merge that starts none. It works for a merge on the site too, follows **Wake on CI** of the Agent mode, and agents no longer sit in a loop waiting for you to merge.
- Share your devices with one or more Organizations through a reusable organization resource access system (Only owner, Admins only, All members, or Selected members). Organization administrators can view and configure attached devices in Settings → Organizations → [Org] → Devices and share owned devices from Settings → Cloud & Devices, while day-to-day usage stays separate from administration. Members work in that Organization's Spaces on shared devices with their own confirmed client, isolated chats and worktrees, and an explicit **Use on this account** switch to disconnect and hide any machine they do not need.
- Choose where you work in Settings → Cloud & Devices: this computer and other devices, only this computer, or only other devices. With **Only other devices** the desktop app works like the web version: this computer is hidden, runs no agents and turns off its Remote access, while its chats and folders stay and come back when you switch back. Personal chats now run on any of your devices too (needs a new installer).
- Choose Stable or Canary once for your account in Settings → About. Every desktop app you sign in to and every managed Linux server you own follows the choice, also one that was offline. A server switches after it has a version with this feature, and going back to Stable waits until it catches up with Canary.
- Move a Space's folder to another repository for everyone: an Organization administrator picks **Change repository** in the folder's menu in **Edit folders**, and can change it in the Organization's other Spaces with the same repository too. Clones of the old address switch to the new one when their Space opens, and Clowdy says which ones did. Files and branches stay as they are, and a clone with an address of its own, such as a fork, is left alone.
- Your settings follow your account. Side panel order and Info blocks, language, chat, chat list, diff and new chat preferences are the same on every device you sign in to, and so are Autopilot profiles, delegation, worktree start, branch prefix, attribution, Sync after commit and when archived chats are deleted. A device that was offline catches up when it connects. The color theme, the Space switcher and the side rails stay on each device, as do Autopilot permissions, sign-ins, paths and limits.

## 2026-12-28

- Invite people to an Organization by email. The link shows the invited address, helps people switch accounts or sign up, and accepts only an account with that verified address.
- Use the SSH keys of your Mac on your Linux devices, with no private key on them. When a chat, a terminal or Clowdy's Git on a device logs in to a server or signs a commit, your Mac shows who asks, the server, the command and the key, and signs only after you allow it: once, for the chat, or always for that server. Works with key files in `~/.ssh` and the keys of Secretive, 1Password and other SSH agents. Switch it on for all your devices under **SSH keys from this Mac** in Settings → Security, where you can also hide keys, ask for Touch ID every time and forget kept answers. The Security page takes the place of System Access and keeps its macOS permissions (macOS and devices connected through Cloud).
- See and use the Browser tabs of the Clowdy app on your Mac from the web: the same tabs, pages and sign-ins, also while the Mac is locked or its display is off. Open an address, switch and close tabs, and take over a page an agent works in. The Clowdy app has to be running on the Mac.
- See what you are choosing: when an agent asks about a layout, a design or code, the options stand side by side as cards with a picture of each. Press **Run** to try a working mockup large, go through the options with the arrow keys and choose there. Agents build mockups in HTML with Tailwind classes, Lucide icons and scripts of their own, kept apart from the app, or draw them in ASCII.
- Continue without signing in on Desktop to open folders and chat with configured agents. Sign in later and connect an existing local Space from its settings to enable tasks, shared memory, sync and collaboration.
- See what a push starts: when an agent pushes a branch, the chat shows the workflows of that commit, such as a deploy, also without a pull request, on GitHub and GitLab. Clowdy wakes the agent when they fail, in Copilot too. All runs of one commit are one card with the names they have on the site, and a chat in the list shows the icon of its linked pull request.
- See the CI of a pull request from its row in Changes and Info: the counter shows what failed and how far the rest got, and opens the jobs, steps, times and the reason of a failure, on GitHub and GitLab. **Fix with the agent** puts the failure into the message box for you to send, and **Re-run failed** starts the failed jobs again. The pull request icon in the chat list shows the same on hover: its title, state and jobs. The row, the card in the chat and Merge when ready always show the same state. After the merge they show what it started, such as a release or a deploy, also in the chats the pull request is linked to.

## 2026-12-27

- Generate and edit images from any agent: choose an **Image provider** (Automatic, Codex, Antigravity, Cursor or Off) and an optional **Image fallback** in Settings → Chat. Generated images render as native cards naming the provider and any fallback, appear in the chat's **Outputs** with thumbnails, and open in the image preview gallery alongside image file outputs.
- Watch CI in the chat: a card at the end of the conversation shows the checks of its pull requests, or a release or deploy the agent follows, with every job and step, live times and the reason of a failure. Clowdy watches the run and wakes the agent when it ends, so the agent no longer sits in a waiting command. **Fix with the agent** and **Re-run failed** are on the card, and the run opens from its header. GitLab works the same way: merge request checks and pipelines of a branch, a release or a deploy, with a self-managed server too. This replaces the CI switch of Autopilot's triage.
- Find what a chat produced in **Outputs** in its Info panel: the files, folders and links its agents and threads added, together with the outputs of its tasks. Click one to open it, or remove what no longer matters. Pull requests stay under Source control. Hide or move the section in Settings → Chat (awaiting integration).
- Use Clowdy in a phone's browser: the chat fills the screen, the chat list slides in from the left and Info, Changes, Tasks, Files and Docs from the right, with buttons or a two-finger swipe. Review and commit changes, read files, and open every setting. Dialogs and tasks open as drawers from the bottom, and the phone's back gesture returns to where you came from. Install it to the home screen to open it without the address bar, with the phone's own bars in the color of the theme. Terminal, Browser and Ask stay on larger screens.
- Chats and agents that wait for your answer are gathered under **Need your attention** at the top of the activity list, in the header, menu bar, notch and Dynamic Island, with the name of their Space. The Dynamic Island list now looks like the one in the app (awaiting integration).
- The activity indicator picks its place by itself: the Dynamic Island on a Mac that has one, the notch on a Mac with a notch, and the app header everywhere else. A place you chose before stays, and **Automatic** in Settings → Notifications brings this back (awaiting integration).
- Open project shortcuts and recently visited pages from the Browser’s new tab. Type a name or address to find either in address bar suggestions. Recent pages belong to the current Space and browsing session (awaiting integration).

- Every device works like this computer: add, rename and remove a Space's folders on it, choose its memory, worktree start, Autopilot, agents and storage settings from **Settings**, open files and images from its chats, and get its notifications. A device you choose stays chosen while it is offline, and Clowdy opens where you left it even when that was a Space on another device. Settings of a device can be changed only by its owner; a device with an older Clowdy asks to be updated (awaiting integration).
- Preview pages from the selected Linux worktree device in the existing Browser panel (preview, awaiting integration). The preview streams updates, keeps the page available when you switch worktrees, and supports typing, drag and drop within the page, text selection, tab icons and responsive layouts. Device owners can install the browser from the panel on supported Linux hosts.
- Share a hosted browser tab with an agent on a supported Linux device connected through Cloud (preview, awaiting integration). The agent can open a page or attach to the selected tab after site approval. **Open in Browser** shows the same tab, and interacting with the page takes back control.
- On macOS, browse in a native tab through the selected worktree device over verified SSH or Clowdy Cloud (preview, awaiting integration). Links to the device's `localhost` open on that device. Tabs stay open when you hide the panel or switch worktrees, and keep their addresses and errors if the route drops. Reload can reopen a tab once a route is available.
- Share a native Desktop Browser tab with an agent running on an enrolled device (macOS preview, awaiting integration). With an authorized Cloud connection to the device, the agent can open a page or attach to the selected tab after site approval. The agent uses the same tab you see and can hand control back to you. A chat connected through SSH still sends its messages over SSH.
- Hide Space folders per device from **Edit folders** or the sidebar folder menu, browse hidden folders and their chats from a bottom **Hidden folders** popover with rolled-up activity indicators, and open **Archived chats** from the bottom sidebar bar. In a new chat the hidden folders are in a submenu of the folder picker (awaiting integration).
- Work on another device without setting up its folders here: when another device has the Space, the folders that are not on this one take a single quiet row in the sidebar, and a new chat starts on the device you used last in that Space (awaiting integration).
- Choose which sections appear in the chat Info panel and drag or arrow-key reorder them in Settings → Chat, with the Always show chat info switch mirrored there (awaiting integration).
- Use private repositories on Bitbucket, Codeberg, Azure DevOps or your own Git server without a terminal: Clowdy shows the SSH key of the computer or device, or creates one, to add to your account there. It appears when a clone needs access and in Settings → Source Control. **Create PR on Bitbucket**, Codeberg or Azure DevOps pushes the branch and opens the site's own form (awaiting integration).
- Device lists show the logo of each device's system, such as macOS, Windows or Ubuntu, as Cloud & Devices does (awaiting integration).

## 2026-12-26

- Follow an agent's checklist in the Info panel above Tasks and Agents, or as a progress pill around chat and activity status dots with a step-list card on hover; configure message-box and chat-list visibility in Settings → Chat and the Space Display menu (awaiting integration).
- Open a Space of your account on a new computer and start working right away: Clowdy links the folders it finds and gives every other one a place in the projects folder. A folder that isn't on this device yet is grey in the sidebar and opens **Edit folders**, where one button does what it needs: clone it, or choose a copy you already have. A first message or **Clone repository** in a new chat, Changes and Info clones it too. Settings → Spaces shows every Space in one list with one page each (awaiting integration).
- Delete a Space for good: its page asks for the Space's name, then erases it with its tasks, attachments, notes and settings for everyone. The same confirmation can delete it from this device with its chats, and move its folders to Trash. Otherwise, and on every other device, the Space goes on as a local one with its chats and files. Any Space can also be hidden on one device, from its menu or its page. Both replace archiving a Space (awaiting integration).
- Your Spaces keep one order on all your devices: drag them in Settings → Spaces, including those with no folder on this computer (awaiting integration).
- Clone private GitLab repositories with your GitLab CLI sign-in, on GitLab.com and self-managed servers. When a clone needs access, the setup dialog offers the sign-in of the host the repository is on (awaiting integration).
- Clowdy waits less on itself: quick reads no longer queue behind slow Git and provider reads, removing a worktree answers before its files are deleted, devices come back faster after a dropped connection, and long chats open and stream with less work.

## 2026-12-25

- Use one **Edit folders** list to connect, locate, or clone a Space's folders on this computer or an enrolled device, and to add new ones to either. It works in the web version too. Open the relevant folder there when chat preparation needs attention (awaiting integration).
- Give a worktree a custom name in the chat sidebar and clear it to show the current branch again. Names are saved on this device (awaiting integration).
- Open a shared Space on desktop to find local checkouts, connect existing folders or clone selected repositories into the folders you choose. Shared tasks stay available during setup. When Personal is your only Space, an optional introduction explains how Spaces group folders and share work with a team (awaiting integration).

## 2026-12-24

- Track total elapsed duration of the current or last agent run across steers, waits, and nested child threads, displayed in the Info panel's Context usage block, which shows how long ago the run ended once it is over, while preserving the working indicator during pending thread notices (awaiting integration).
- Desktop now signs in through a browser on a fullscreen login screen before opening a workspace, automatically pairs this computer and Personal Space to your account, and keeps custom server URL selection tucked in the bottom-right corner (awaiting integration).
- Keep reading and updating tasks, notes, and Space settings when Cloud is unreachable or slow: local persistent caches and ordered outbox queues apply changes immediately and sync once the connection returns, while direct SSH tunnels to Linux hosts continue to work (awaiting integration).
- Follow an agent's live checklist above the message box across all providers (through Clowdy's own checklist tool/CLI or native checklist fallback). Expand it for step status, priority, descriptions, and plan notes, and see recent child-agent activity as it changes (awaiting integration).
- Find tasks on the current Space's board by key, title or description in Quick Search and open them directly from the results (awaiting integration).
- Generate a GitHub pull request or GitLab merge request to the destination selected in Merge into. The action is primary for a protected branch and available in the menu for another published branch (awaiting integration).
- Source control recommends generating a GitHub pull request or GitLab merge request into a protected branch, or previewing a local merge into an unprotected branch. When the current branch has both incoming and outgoing commits, the primary action says Pull & Push and shows how many commits are ready to push (awaiting integration).

## 2026-12-23

- An agent can keep using a browser tab it already controls when you switch to another Space, and the tab is there when you return (awaiting integration).
- Choose Stable or Canary in Settings → About. Canary checks for signed desktop updates built daily from `next` and applies compatible updates on relaunch (requires a compatible desktop shell).
- Managed Linux devices share manual update checks, selected-version installation and automatic-update preferences in Settings → Cloud & Devices over SSH or authorized Cloud. Updates use the host’s verified release channel and report persisted outcomes after reconnect; initial SSH setup uses published signed packages (awaiting integration; SSH host controls require an updated native shell).
- Pause outgoing Cloud and SSH device connections in Settings → Cloud & Devices while working locally. Resume them anytime with the same saved devices (awaiting integration).
- Space settings can automatically archive completed and canceled tasks after 14 days and delete them after 30 days in the archive. Existing Spaces have to enable automatic deletion and see a preview before saving. Clowdy Cloud limits task attachment storage to 1 GiB per personal or shared Organization and stops accepting uploads when the server reaches its disk reserve.

## 2026-12-22

- Sync chat read/unread state, unsent drafts (including `ask_user` answers and new-chat drafts with their uploaded attachments), and sidebar worktree and chat order per user across Desktop and Web through the machine daemon (awaiting integration).
- Install the built-in provider CLIs from Providers on Windows through WinGet or the vendor's PowerShell installer. Official setup instructions are available when an installer cannot run on the selected computer (awaiting integration).

## 2026-12-21

- Ask an agent to register a known MCP server for the current Space or globally on the chat’s machine. Approve the registration in chat and complete any required sign-in in Settings → MCPs (awaiting integration).
- Confirm remote access from a trusted device by entering the short number shown on a new browser or desktop session. When an enrolled machine is waiting for authorization, the web workspace opens directly to confirmation (preview).

## 2026-12-20

- Confirm a browser or desktop session once to control your enrolled Mac and Linux machines with Remote access enabled. Confirm the first session from an enrolled host and later sessions from a trusted client. Account shows active sessions and lets you sign them out or revoke remote access (preview).
- Per-mode Grill auto-answer timeout (`Auto-answer after, minutes`) in Agent mode settings, with Copilot enabling Grill by default with a 5-minute countdown. Open `ask_user` cards show a live countdown in the footer that cancels on manual interaction, auto-answer using recommended options (or ask the agent to decide when none is marked), and label auto-answered replies in the stream and prompt while always keeping permission approvals waiting.
- Clowdy memory for every agent: notes about you that follow you across projects and signed-in computers, and notes per Space shared by everything that works in it. Every agent sees the list of notes in each run, the chat's main agent saves and updates them, and Settings → Memory turns memory on or off and lets you view, edit and delete notes. Personal notes live in your Cloud account when signed in and on this computer otherwise; synced Spaces keep their notes in the cloud.
- Switch providers in an existing chat from the model picker. The next message starts a new provider session with access to earlier messages, and the chat keeps its history, worktree and linked tasks.
- Automatically refresh a large idle chat context on the next message. Adjust the token threshold or turn off refresh in Chat settings.
- Chat identifies common shell commands by what they do, including Git operations, code search, file reads and project checks. Simple command chains stay on one activity row, with their original command and output available on expansion.
- Unified Personal Space sync across devices with backend task merging, uploaded Space icons stored on the backend, cross-Organization Space moves, an Organization switcher when belonging to multiple Organizations, Cloud Account and Organization settings parity on Desktop and Web, targeted email invitations surfaced in a sidebar card, and step-specific workspace Git preparation errors with retry.

## 2026-12-19

- Added the Clowdy workspace shell to `apps/web` over shared `@clowdy/app` UI, in-memory browser session tokens for `/v1/*` and tunneled machine WebSockets, embedded Account, Organization, People and Cloud Space settings, and a disabled new-chat composer prompting to connect a device until an execution machine is online for the Space (preview).

## 2026-12-18

- Added syntax highlighting for the CodeMirror language catalog in Files, Changes and the Markdown editor. Languages are detected from filenames or fence labels and loaded on demand.
- Commands and development servers can ask for arguments before starting. Set defaults in the launch file, including the current Git branch.
- Info always shows Commands and links. Add scripts from the repository's `package.json` to its launch configuration with one click.
- Added paginated, searchable commit history with author/co-author avatars in the Changes scope selector, a commit detail header with adjacent-commit navigation, a collapsible file filter toggle, and stacked branch/comparison base controls in the Source control sidebar.
- Drag an idle chat onto a folder or worktree heading in the same space and on the same machine. In the chat’s worktree menu, choose an existing worktree or create one from the current checkout’s commit. Its next turn uses the destination and carries over its chat history.
- Added a shared folder editor in a space’s settings and its Space menu. Folder changes apply as they happen, with confirmation for removals and changes to the main folder. When removing folders or an entire space on a local desktop, the confirmation can move eligible folders to the system Trash.

## 2026-12-14

- Added macOS Computer Use settings with an on/off switch, app approvals, protected apps, and links to system permissions from Computer Use and Dictation.
- Added OAuth 2.1 authorization for remote HTTP MCP servers in Settings > MCPs (auto-probing, DCR + PKCE browser sign-in for local and enrolled remote daemons, `SecretBox`-encrypted token storage, and a refreshing local reverse-proxy for agent sessions), simplified the Add/Edit MCP dialog to a single Command-or-URL field, and removed legacy `sse` MCP transport.
- Agents can start a delegated thread from an earlier answer in their chat, sharing the history through that answer and giving the thread its own brief.

## 2026-12-13

- Added English, Spanish and Russian language selection for Desktop and Web, with device-language detection, live switching and an account preference for transactional emails (preview).

## 2026-12-12

- Added Clowdy Cloud sign-in and remote device pairing in Settings (preview).

- Added a Worktrees settings page for new-chat and branch defaults, folder setup, and worktree management by space.

- Updated `ask_user` to ask 1–4 questions at once with single- and multi-select options, per-question rich text and file attachments, Reforma-style bordered cards with a sticky footer, and inline answered cards showing picked rows at full strength.

## 2026-12-11

- Unified enrolled machine workspaces onto the native daemon API over a multiplexed backend tunnel, giving enrolled chats and worktrees the standard Desktop chat composer, Files, Docs, Terminal, Changes, Cmd+K search, full-size attachments, and dev server controls.
- Added per-worktree daemon binding in the desktop app, a machine selector when starting drafts, a small machine badge on non-local worktree groups, Space provisioning on first use, and direct opening of your own chats from shared tasks while teammates' chats stay private.
- Worktree removal can also delete the branch from origin through an explicit switch, including in bulk cleanup. An enrolled workspace with Personal identity uses the machine’s configured GitHub or GitLab credentials. Team identity uses the authorized GitHub App.
- Automatic Personal organizations and browser profile settings, with editable names, uploaded avatars, Gaze and optional Gravatar, appearance and session management.
- Per-chat fast mode on supported models, with a lightning toggle in the model picker.
- Optional parent-provider preference for delegated threads and workflow workers, with quota-aware fallback.

## 2026-12-10

- Automatic cleanup of clean, merged Clowdy chat worktrees after 12 idle hours in the archive, keeping branches and chat history.
- Persistent desktop connections for interactive requests and events, with bounded background traffic and incremental chat recovery after reconnect (remote execution remains in preview).
- Public backend account registration, verified email and password recovery, configurable Google and GitHub sign-in, self-service Organizations and redesigned authentication pages.
- Recognize self-managed GitLab hosts from existing authenticated `glab` logins before opening Settings or Changes, with discovery refreshed for repository reads.
- Agents can start existing local tasks in independent root chats, optionally with a new worktree and provider/model overrides.
- Native GitLab integration through the GitLab CLI (`glab`): install and sign in from Settings for GitLab.com and self-managed hosts you add, merge request status and history with target branch, approvals and pipelines, Create MR and Publish repository to GitLab, nested groups included.
- Managed branch stashes preserve uncommitted work when switching branches and can be inspected in the native diff viewer.
- Reopen recently closed browser tabs with a keyboard shortcut.

## 2026-12-09

- Offline voice dictation in the chat composer with live transcription, microphone selection and local voice activity detection.
- Redesigned Tasks workspace: filtered list and Kanban views, task priorities and estimates, local file attachments, inline sub-task creation, label management and a date-grouped archive.
- Live compact browser preview beside agent conversations.
- Recall, edit and browse previous prompts using the arrow keys.
- Native macOS menu bar activity indicator and configurable activity placement.
- Measured prompt cache hit rate in chat context usage.
- Smarter cross-provider delegation balancing when an agent approaches its subscription limit.

## 2026-12-08

- Self-hosted collaboration backend preview: shared Spaces and task boards, machine pairing, remote chat execution and scoped member preferences.
- Task assignment to human members and persistent AI members.
- Mermaid diagram rendering in chat Markdown.

## 2026-12-07

- Optional repository-scoped GitHub App access alongside the default native GitHub CLI integration.
- Native and Clowdy workflow configuration, configurable delegation role contexts and quota-aware model selection.
- Browser annotations with editable element and region selection and saved hover previews.

## 2026-12-06

- Project preview servers, commands and links from launch configuration, with integrated start and stop controls.
- Responsive browser device previews, page annotations with screenshots, downloads and browser data controls.
- Configurable delegation roles, model pools and role-specific tool access.

## 2026-12-05

- Agent browser control with page observations, visible actions and user takeover (alpha).
- Local macOS computer use through Clowdy, independent of a provider's own computer-use integration (alpha).
- GitHub repository initialization and publishing from the workspace.
- Shared agent permission settings and automatic chat archive retention.

## 2026-12-04

- Built-in browser with per-Space tabs, local HTML previews and chat-linked browser previews.

## 2026-12-03

- Dockable side chats and inline attachment references.
- Agent installation, sign-in and interactive operations from integrated terminals; configurable agent-generated chat titles and Git text.

## 2026-12-02

- Expanded agent catalog and managed CLI setup, updates, sign-in and model discovery.
- In-app chat notifications and notification settings.

## 2026-12-01

- Recoverable scripted agent workflows with parallel workers and configurable concurrency.
- GitLab merge request creation in the browser.
- Task work locations that link back to the relevant checkout and pull request.

## 2026-11-30

- Cross-Space agent activity overview and per-worktree Git comparison base.
- Link existing tasks to chats and send image attachments to capable agents.

## 2026-11-29

- SSH remote server setup and signed Linux server packages (preview).
- Autopilot can continue an orchestrator when tracked tasks remain open.
- Task labels, task-to-chat launch and file attachments in agent question answers.

## 2026-11-28

- Remote environments over managed SSH tunnels (preview).
- Task references to files and folders, and the ability to move a child thread into its own root chat.

## 2026-11-27

- Configurable thread delegation, usage-limit countdowns and guarded worktree cleanup.
- Thin desktop shell with signed application bundle updates.
- Spaces replace projects as the workspace organization model.

## 2026-11-26

- Independent new-chat drafts and switching between recent chats.
- Branch switching directly from worktree cards and visible agent counts in chat rows.
