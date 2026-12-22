# Windows provider installation

**Goal:** Let users install built-in provider CLIs from Providers on the selected Windows computer. `CLO-848`

**Decisions**

- Use a vendor-documented native Windows method for each provider that supports one. Prefer WinGet when the vendor documents its package. Offer the vendor's Windows instructions or environment requirements where an installer or prerequisite is unavailable.
- Use an explicit Install action and rediscover the executable in the selected environment before marking the job done. Preserve existing installations and executable overrides.
- Reuse provider maintenance jobs, operation terminals and guide dialogs. Enable installation only. Automatic updates and provisioning another operating system are outside this work.

## Stage 1 — WinGet and Windows discovery

**Task:** `CLO-849`

- [x] Verify the installer workflow with Claude Code as the pilot.
- [x] Find the installed command using current Windows search paths and give accurate guidance when WinGet is missing.

**Files:** `apps/daemon/src/providers/maintenance.ts`, `apps/daemon/src/process/winget.ts`, `apps/daemon/src/github/installers.ts`, `apps/daemon/src/engine/acp/discovery.ts`, `apps/daemon/src/providers/claude/index.ts` and the provider settings view.

**Verify:** Focused installer, discovery, source-control and provider settings tests. Real Windows installation requires a native test machine.

**Commit:** `897791ef6` — 158 daemon tests and 131 provider settings tests passed, along with daemon typecheck, scoped lint and independent review. The installer was simulated on macOS.

## Stage 2 — Provider catalog

**Task:** `CLO-850`

**Depends on:** Stage 1.

- [x] Verify a documented Windows method for every built-in provider.
- [x] Wire both installer types into the shared flow and keep the setup guide for unavailable installers.

**Files:** `apps/daemon/src/providers/builtin.ts`, its provider modules, `apps/daemon/src/providers/types.ts`, `apps/daemon/src/providers/maintenance.ts` and the provider installer and settings tests.

**Verify:** Focused tests cover each supported installer type, provider discovery and manual guidance. Run the native installers only in an isolated Windows environment.

**Verification:** 171 focused daemon tests passed on macOS. The two Cursor launch checks were rerun after the final change. Daemon typecheck, scoped lint and independent review passed. Native WinGet, PowerShell and Providers UI are pending an isolated Windows run.

| Provider | Windows installation source |
| --- | --- |
| Claude Code | [WinGet: Anthropic.ClaudeCode](https://code.claude.com/docs/en/setup#install-claude-code) |
| Codex | [WinGet: OpenAI.Codex](https://github.com/microsoft/winget-pkgs/tree/master/manifests/o/OpenAI/Codex) |
| Copilot CLI | [WinGet: GitHub.Copilot](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli#installing-with-winget-windows) |
| OpenCode | [WinGet: Anomaly.OpenCode](https://github.com/microsoft/winget-pkgs/tree/master/manifests/a/Anomaly/OpenCode) |
| Kimi Code | [WinGet: MoonshotAI.KimiCodeCLI](https://github.com/microsoft/winget-pkgs/tree/master/manifests/m/MoonshotAI/KimiCodeCLI) |
| Pi | [WinGet: EarendilWorks.pi](https://github.com/microsoft/winget-pkgs/tree/master/manifests/e/EarendilWorks/pi) |
| Cursor CLI | [Standalone PowerShell installer](https://forum.cursor.com/t/native-windows-build-of-cursor-cli-without-wsl-requirement/150073/4) |
| Antigravity CLI | [PowerShell installer](https://antigravity.google/docs/cli-getting-started) |
| Grok Build | [Classic CLI PowerShell installer](https://github.com/xai-org/grok-build#installing-the-released-binary) |
| Hermes | [PowerShell installer](https://hermesagent.com/docs/getting-started/installation) with onboarding, gateway service and optional computer-use tools skipped |
| Oh My Pi | [Publisher's PowerShell installer](https://github.com/can1357/oh-my-pi/blob/main/scripts/install.ps1) in binary mode |

On Windows, Codex and Kimi also recognize their architecture-specific WinGet executables when the package manager updates PATH without creating a command alias. Codex lets WinGet select scopes for its documented VC++ dependency. The standalone Cursor package exposes a PowerShell launcher which delegates to bundled Node. Clowdy starts that native executable for the standard install location and distinguishes the Cursor command from the `agent.exe` also published by Grok Build. Promoting a staged Cursor update remains the responsibility of Cursor's own launcher.
