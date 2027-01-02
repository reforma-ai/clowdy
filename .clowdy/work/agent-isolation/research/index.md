# Linux launch and device settings

The device owner wants one policy for agents started by Clowdy, including agents in factory runs. The policy grants specific host paths and optionally selected network connections. It applies to processes on the device regardless of which client started a chat.

## Existing launch surfaces

- `apps/daemon/src/engine/index.ts` creates an ACP engine for every real provider, including custom ACP entries. `apps/daemon/src/engine/acp/session.ts` starts the resolved adapter or binary through `spawnInOwnGroup`. The `command`, `args`, `cwd`, and environment meet there. Credentials for the daemon tool bridge are scoped to that process and lifetime.
- `apps/daemon/src/automations/scripts.ts` starts separate shell steps. Provider discovery, login, titles, Git, the browser and user terminals also have distinct execution paths.
- `apps/daemon/src/engine/acp/bridge.ts` serves agent CLI and MCP requests on the daemon's loopback network. A private agent network needs an explicit connection to this bridge.
- `packages/app/src/features/backends/MachinesPage.tsx` composes local, Cloud, and SSH device rows. `RemoteMachineSshRow.tsx` also handles a single physical machine reachable via both Cloud and SSH. The page currently groups the sleep and database controls below the device list. Per-device renaming and organization access already have separate dialogs and access checks.

## Linux probes

The probes used Bubblewrap 0.11.1, temporary fixture directories, and no model credentials. A grandchild shell could write the writable workspace and could read the read-only grant. A private host file was absent even through a symlink inside the workspace. A synthetic environment variable was absent after clearing the environment.

Claude 2.1.358 and Codex 0.180.0 returned their versions inside the reduced filesystem. The pinned Claude (0.115.1) and Codex (2.13.0) adapters each answered an ACP `initialize` request in a private network. A full model turn was not attempted.

`codex sandbox -- /bin/echo …` succeeded on this host and failed when nested inside the tested Bubblewrap profile, even without `--disable-userns`. Boot alone does not prove that a provider's own shell sandbox will work inside an outer one. The current upstream Codex ACP docs describe external sandbox mode. The source of the exact adapter pin must establish what can be configured and how it preserves permissions before integration.

An isolated network could not connect to a disposable host loopback listener. The same listener was reachable in a sandbox with the device network. A linked Git worktree mounted by itself failed `git status` because the repository database lives outside it. Adding the corresponding Git database as a read-only mount made `git --no-optional-locks status --short` succeed.

A second local probe connected an isolated process to one disposable host HTTP service over an explicitly mounted Unix relay. A second HTTP service on host loopback remained unreachable. This establishes the routing primitive for the Clowdy bridge and selected model ports. The pinned Codex adapter bundle contains `agent-full-access` and does not contain `externalSandbox`, `external-sandbox`, or `CODEX_ACP_EXTERNAL_SANDBOX`. Do not change the provider permission preset to make nesting work.

## Implemented boundary

- The provider and ACP adapter start inside Bubblewrap. Its filesystem grants use already-open file descriptors, and credentials reach the in-sandbox launcher through an unnamed descriptor. The persistent provider home belongs to one device actor, Space, and provider.
- Restricting the network creates a separate IP namespace. The daemon relays only the session's tool bridge and the approved loopback TCP model ports. Socket files in a directory the owner grants can still reach their services. Daemon-managed tools and automation shell steps retain their separate execution paths.
- Bubblewrap needs file-descriptor mount support and usable Linux user namespaces. The exact pinned Claude, Codex, and Pi adapters installed without lifecycle scripts and completed ACP initialization through the new launcher. Claude and Codex used their actual executables. The Pi handshake used a stand-in executable because Pi was absent on the test device. Model turns and provider-native sandboxes still need to be verified on actual target devices. A nested Codex sandbox failed on the test host, with its configured permission preset left intact.

## Sources

- [Bubblewrap command reference](https://manpages.debian.org/unstable/bubblewrap/bwrap.1.en.html)
- [Claude Code Bash sandbox overview](https://code.claude.com/docs/en/sandboxing)
- [Codex ACP permissions](https://github.com/agentclientprotocol/codex-acp/blob/main/docs/permissions.md)
- [Git worktree database layout](https://git-scm.com/docs/git-worktree.html#_details)
