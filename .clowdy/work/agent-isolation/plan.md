# Device settings and Linux agent isolation

**Goal:** Open settings for a specific device and let its owner restrict the files and network available to agent processes on Linux.

**Feature task:** `CLO-1382`

**Research:** [Linux launch and device settings](research/index.md)

## Decisions

- Open Device settings from the overflow menu of the selected device. The window contains General, Security, and Access. Move name, sleep mode, and database maintenance into General. Put organization sharing in Access and keep the direct **Share with organization** menu entry.
- Store isolation on the device. The scope is the agent adapter, the provider process, and their descendants in chats and automations. Existing daemon operations and automation shell steps keep their own execution paths.
- Open the folders of the run's Space and its worktrees automatically. Additional grants name paths on that device and distinguish read-only and read/write. Granting the entire Clowdy folder is an explicit grant because it can include other Spaces.
- Use three network choices: Clowdy only, Clowdy and selected local models, or device network. A restricted network must hide other host loopback services and retain the authorized session bridge. Apply the settings to new agent sessions.
- Deliver from `kachurun/device-agent-isolation`, a dedicated worktree based on `next`. The feature has no dependency on the factory branch. Automation agent steps pick it up through the shared launch path when the branches are integrated.

## Stage 1: Device settings window

**Task:** `CLO-1384`

**Depends on:** None

Replace the inline device settings section with a window from the device menu. Preserve per-device rename and sharing semantics for local, Cloud, SSH, and combined device rows and the current access checks. Use the clicked device's transport for the daemon settings. Verify the menu, organization access, and device targeting. The Security panel joins this window when the daemon capability is available.

**Verification:** Reviewed device targeting, organization loading, and dismissal during writes. The app tests cover direct sharing, delayed organization data, and device-specific settings. The window was inspected on the rendered desktop fixture.

## Stage 2: Linux process isolation

**Task:** `CLO-1383`

**Depends on:** None

Verify the filesystem boundary and restricted network bridge on Linux. Integrate opt-in enforcement at the common ACP launch. Keep temporary files, system and provider runtime requirements, environment, credentials, and host sockets within explicit grants. Check what happens with provider sandboxes, package adapters, session resume, worktree Git metadata, and agent lifecycle. Fail a restricted launch when the policy cannot be applied. Expose device owner settings and a capability over the current transport.

**Verification:** Ten focused daemon tests passed, including file and network enforcement in real Bubblewrap, separate homes for actors in one Space, and owner-only settings. Claude, Codex, and Pi ACP adapter initialization succeeded through the new launcher. Pi's executable was a stand-in. In the broader ACP run a steering timing assertion exceeded its 1.5 second threshold. It passed three comparative reruns on both this branch and the baseline.

## Stage 3: Security panel and integrated checks

**Task:** `CLO-1385`

**Depends on:** `CLO-1384`, `CLO-1383`

Show the Security tab for a capable device and wire the filesystem and network choices. Validate permissions on the selected daemon and report unavailable paths or capabilities. Verify local and remote targeting, clean agent launch and failure behavior, and the rendered window at relevant widths. Deliver verified changes on the chat branch.

**Verification:** The four affected app suites passed 131 tests. The app and daemon typechecks passed. The fixture rendered General and Access at desktop widths and Security at 420 px, including the local model port controls.
