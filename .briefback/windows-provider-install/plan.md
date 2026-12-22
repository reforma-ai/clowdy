# Windows provider installation

**Goal:** Let users install built-in provider CLIs from Providers on the selected Windows computer. `CLO-848`

**Decisions**

- Use a vendor-documented native Windows method for each provider that supports one. Prefer WinGet when the vendor documents its package. Offer the vendor's Windows instructions or environment requirements where an installer or prerequisite is unavailable.
- Use an explicit Install action and rediscover the executable in the selected environment before marking the job done. Preserve existing installations and executable overrides.
- Reuse provider maintenance jobs, operation terminals and guide dialogs. Enable installation only. Automatic updates and provisioning another operating system are outside this work.

## Stage 1 — WinGet and Windows discovery

**Task:** `CLO-849`

- [ ] Verify the native installer workflow with Claude Code as the pilot.
- [ ] Find the installed command using current Windows search paths and give accurate guidance when WinGet is missing.

**Files:** `apps/daemon/src/providers/maintenance.ts`, `apps/daemon/src/process/winget.ts`, `apps/daemon/src/github/installers.ts`, `apps/daemon/src/engine/acp/discovery.ts`, `apps/daemon/src/providers/claude/index.ts` and the provider settings view.

**Verify:** Focused installer, discovery, source-control and provider settings tests. Real Windows installation requires a native test machine.

## Stage 2 — Provider catalog

**Task:** `CLO-850`

**Depends on:** Stage 1.

- [ ] Verify a documented Windows method or platform limitation for every built-in provider.
- [ ] Wire supported installers into the shared flow and provide actionable guidance for the remaining providers.

**Files:** `apps/daemon/src/providers/builtin.ts`, its provider modules, `apps/daemon/src/providers/types.ts`, `apps/daemon/src/providers/maintenance.ts` and the provider installer and settings tests.

**Verify:** Focused tests cover each supported installer type, provider discovery and manual guidance. Run the native installers only in an isolated Windows environment.
