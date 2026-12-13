# Surfaces and Copy

## Summary

User-facing text in Clowdy spans five runtime environments: the **Desktop renderer** (the largest surface by far), **Electron main** (native menus, tray, system dialogs, browser permission prompts, boot screen), the **Collaboration web app** (`apps/web`), the **Daemon** (provider statuses, settings metadata, task/chat defaults, errors, and backend emails), and **shared UI/domain packages** (`@clowdy/components`, `@clowdy/file-manager`, `@clowdy/protocol`, `@clowdy/lib`). Any i18n architecture must respect strict package import boundaries enforced in `biome.json` and the split between OTA-updatable bundles (`renderer/`, `daemon/`, `system-skills/`) and shell-only releases (`main/`, `preload/`).

## Estimated surface volume

Static scan of non-test, non-CSS `.ts`/`.tsx` source files (excluding `.d.ts`) gives a rough sense of scale:

| Area | Non-test TS/TSX files | Total lines | Files with text hits | ~JSX text nodes | ~Capitalized string literals |
| --- | --- | --- | --- | --- | --- |
| `apps/desktop/src/renderer` | 823 | 129,569 | 507 | ~495 | ~4,003 |
| `apps/daemon/src` | 387 | 105,044 | 299 | ~301 (template/strings) | ~2,965 |
| `apps/desktop/src/main` | 123 | 37,663 | 97 | ~175 | ~1,077 |
| `packages/components/src` | 211 | 20,789 | 89 | ~60 | ~226 |
| `packages/file-manager/src` | 30 | 6,469 | 17 | ~18 | ~93 |
| `apps/web/src` | 31 | 4,963 | 19 | ~52 | ~286 |
| `packages/protocol/src` | 29 | 8,357 | 12 | ~10 | ~303 |
| `packages/lib/src` | 27 | 2,605 | 12 | ~24 | ~10 |
| `packages/constants/src` | 6 | 232 | 0 | 0 | 0 |

*(Regex counts include some non-UI strings such as log/error messages, test/fixture strings in `fixture*.ts`, and schema descriptions, so they represent an upper-bound order of magnitude rather than exact translator word counts.)*

## Surface breakdown

### 1. Desktop renderer (`apps/desktop/src/renderer/`)

- **Entrypoints:** `index.html` (`<html lang="en">`, `<title>Clowdy</title>`), `main.tsx`, `App.tsx`, plus a second Vite entrypoint `annotation-overlay.html` / `annotation-overlay.tsx` (used for floating browser annotation cards/composer/footer), and `public/ask-overlay.html`.
- **Feature areas (by file count):** `features/chats` (123 files), `features/settings` (84), `features/changes` (81), `features/tasks` (78), `features/agents` (43), `features/browser` (33), `features/backends` (30), `stream/` + `stream/markdown/` + `stream/clowdyActivity/` (60+), `features/sidePanel` (23), `features/remote` (14), `features/worktrees` (13), `features/files` (13), `features/terminal` (11), `features/openWith` (10), `features/servers` (8), `features/quickSearch` (8), `features/sideChats` (7), `features/notifications` (6), plus `shell/`, `shared/`, and `hotkeys/`.
- **Dynamic UI metadata in renderer:**
  - `hotkeys/registry.ts` & `hotkeys/helpEntries.ts`: Every command declares `title` and `group` (`'General'`, `'Navigation'`, etc.); `groupHelpEntries` currently uses `command.group` as both the sort/group key (`GROUP_ORDER`) and the visible heading on the Shortcuts page.
  - `shared/runStatus.ts`: `RUN_STATUS_VIEW` maps `RunStatus` (`queued`, `running`, `waiting_background`, `waiting_user`, `blocked`, `succeeded`, `failed`, `cancelled`, `interrupted`) to English labels (`Queued`, `Working`, `Background`, `Waiting`, `Blocked`, `Done`, `Failed`, `Cancelled`, `Interrupted`).
  - `features/settings/SettingsWindow.tsx`: `PAGES` defines sidebar `label` and `group` (`General`, `Workspace`, `Agents`, `Clowdy`).
  - `features/settings/skills/SkillRow.tsx`: Renders `skill.description` coming from `apps/daemon` (`SKILL.md` frontmatter of `packages/system-skills` and user skills), alongside `Folder: ...` and `tokenLabel(tokens)`.
  - `daemon/fixture*.ts`: Extensive scripted mock copy (`fixtureData.ts`, `fixtureGitClone.ts`, etc.) used by `?fixtures` mode and screenshot tests.

### 2. Electron main (`apps/desktop/src/main/`)

Bundled as CommonJS via `Bun.build` (`apps/desktop/scripts/main-bundle.ts`):

- **Application & context menus (`menu.ts`, `contextMenu.ts`):**
  - `createAppMenu` mixes Electron native `role` items (`appMenu`, `fileMenu`, `viewMenu`, `windowMenu`, `undo`, `redo`, `cut`, `copy`, `paste`, `delete`, `selectAll`, `quit`, etc. — which macOS translates via OS localization only if the `.app` bundle declares supported `.lproj` resources, while custom `label` items do not) with custom English labels: `Find`, `Find Next`, `Find Previous`, `Check for Updates…`, `Speech`, `Edit`, `Window`, `Reload`, `Force Reload`, `Toggle Developer Tools`, `Actual Size`, `Zoom In`, `Zoom Out`, `Toggle Full Screen`, `Close Ask`, `Minimize`, `Zoom`.
  - `attachContextMenu` (`contextMenu.ts`): `Copy image` plus role-based edit items.
- **Menu bar tray (`nativeActivity.ts`, `nativeActivityBadge.ts`):**
  - Tooltips and menu items: `Clowdy: loading activity`, `Clowdy: activity unavailable`, `Loading activity`, `Activity unavailable`, `No activity`, `Open Clowdy`, `Quit Clowdy`, `Draft`, and `ROW_STATUS_WORDS` (`Working`, `Agents work inside`, `Unread`, `Waiting for you`).
  - Tray image (`nativeActivitySprites.ts` + `nativeActivityBadge.ts`) renders only numeric counters (`0–9`, `99+`), dots, and icons — no localized text.
- **Shell & OTA update dialogs & boot window (`bootWindow.ts`, `updater.ts`, `appUpdates.ts`, `index.ts`, `daemonDialog.ts`, `daemon.ts`):**
  - `bootPage()` in `bootWindow.ts`: Static HTML `data:` URL showing `Updating Clowdy…`, `0%`, `aria-label="Updating Clowdy"`.
  - `updater.ts` & `appUpdates.ts`: `dialog.showMessageBox` sheets (`Clowdy X is ready to install`, `Move Clowdy to Applications?`, `Downloading Clowdy X…`, `Clowdy is ready to update`, `Clowdy is up to date`, `Couldn't update Clowdy`, buttons `Restart to update`, `Later`, `Move to Applications`, `Not now`, `Download`, `Restart`).
  - `index.ts`: Bootstrap failure dialog (`Could not download Clowdy`, `Retry`, `Quit`), close-confirm dialog (`Browser tabs couldn’t be saved`, `Keep open`, `Close anyway`).
  - `daemonDialog.ts` & `daemon.ts`: `Clowdy cannot start its daemon.`, `OK`, protocol mismatch `DaemonError`.
- **Embedded browser prompts (`browser/browser.ts`, `browserPermissions.ts`, `browserDevices.ts`, `browserCapture.ts`):**
  - `browserPermissions.ts`: `Allow microphone/camera?`, `Allow this site to change/read a file or folder?`, `Allow this site to open another app?`, `Allow this site to capture your screen?`, buttons `Deny`/`Allow`.
  - `browserDevices.ts`: `Choose a HID/USB/serial/Bluetooth device`, `Cancel`, `Previous`, `More`, `Refresh`, `Device: ...`, `No devices found`.
  - `browserCapture.ts`: Inline HTML picker (`Choose what to share`, `No screens or windows found`, `Share system audio from all apps`, `Cancel`).
  - `browser.ts`: Unload prompt (`Leave this page?`, `Changes you made may not be saved`, `Stay`, `Leave`), external link prompt (`Open another app?`, `Cancel`, `Open`), and browser tab context menu (`Open link in new tab`, `Open link in system browser`, `Copy link`, `Copy image`, `Save image`, `Cut`, `Copy`, `Paste`).
- **Backend loopback auth error page (`backends/signIn.ts`):**
  - `LOOPBACK_ERROR_HTML`: Static HTML (`Sign-in could not be completed`, `Return to Clowdy and try again`).
- **OS Notifications (`ipc.ts`):**
  - `showNotification` receives localized `title` and `body` directly from the renderer over IPC.

### 3. Collaboration web pages (`apps/web/src/` + backend mail)

- **Web SPA (`apps/web/src/`):** 31 non-test files covering auth (`App.tsx`, `EmailAuth.tsx`, `Signup.tsx`, `SocialAuth.tsx`, `InvitationAccept.tsx`, `AuthCard.tsx`), org administration (`administration/Pages.tsx`, `OrganizationsPage`, `Spaces.tsx`, `People.tsx`, `Policy.tsx`, `AiProfiles.tsx`, `AdminSettings.tsx`, `CreateOrganization.tsx`), and user profile/preferences (`profileSettings/ProfileSettings.tsx`, `AccountSecurity.tsx`, `AppearancePicker.tsx`). `apps/web/src/index.html` also sets `<html lang="en">`.
- **Static serving constraint (`apps/daemon/src/backend/web.ts`):**
  - `loadBackendWeb` reads `apps/web/dist` at startup with `MAX_FILES = 200`, `MAX_BYTES = 16 * 1024 * 1024`, and `SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/`.
  - `TYPES` currently allows **only** `.html`, `.js`, `.css`, `.woff2`, `.svg`, `.png`, `.ico` — **`.json` is NOT in `TYPES`**. Any locale data for `apps/web` must either be bundled as `.js` chunks or `.json` must be added to `TYPES`.
  - Strict CSP (`script-src 'self'`, `connect-src 'self'`, `assetsInlineLimit: 0` in `apps/web/vite.config.ts`).
- **Transactional emails (`apps/daemon/src/backend/mailLetter.ts`, `publicAccounts.ts`):**
  - Server-rendered HTML and plain-text emails for registration, password reset, email change confirmation, and existing-account notices (hardcoded English subjects, headlines, leads, button labels `Sign in` / `Create account` / `Reset password` / `Confirm email`, and `<html lang="en">`).

### 4. Daemon (`apps/daemon/src/`) & Protocol (`packages/protocol/src/`)

A significant amount of English UI text originates in `apps/daemon` or `packages/protocol` and is rendered verbatim by the desktop app:

- **Provider & Agent metadata (`apps/daemon/src/providers/*.ts`, `engine/acp/catalog.ts`, `packages/protocol/src/agents.ts`):**
  - `AgentInfo.detail`, `AgentSignIn.detail`, `AgentUsage.detail`, `AgentUsageWindow.label` (`Session`, `Week`, `Plan usage`), `AgentModels.detail`, `AgentSignInSession.message` & `pasteCode.hint`, `AgentSetting.label` & `description` (e.g. `commitMessageSetting`), `AgentMaintenance.message` (`Installed ...`, `Updated from ...`), `AgentNodeJob.message`, `textNote`, `maintenanceUnavailable`.
  - `PERMISSION_PRESET_NAMES` in `packages/protocol/src/agents.ts` (`Ask for approval`, `Accept edits`, `Smart approval`, `Full access`).
- **Protocol catalogs (`packages/protocol/src/commands.ts`, `docSources.ts`):**
  - `CLOWDY_TOOL_GROUPS`, `NATIVE_TOOL_GROUPS`, and `DEFAULT_DELEGATION_ROLES` carry `label` and `description` fields in English.
  - `DOC_SOURCES` (`Briefback`, `Documents`, `Spec Kit`, etc.) carries `label` strings.
- **Seeded domain entities & magic strings (`apps/daemon/src/domain/`, `packages/protocol/src/domain.ts`):**
  - `DEFAULT_STATUSES` in `apps/daemon/src/domain/projects.ts`: `To do`, `In progress`, `Review`, `Done`, `Canceled`.
  - `BLOCKED_LABEL = 'Blocked'` in `packages/protocol/src/domain.ts`: Stored in SQLite as the label's `name` on project creation/migration and matched by `isBlockedLabel(label)` (`name.trim().toLowerCase() === 'blocked'`).
  - `DEFAULT_CHAT_TITLE = 'New chat'` in `apps/daemon/src/domain/chats.ts`: Stored as a new chat's title and checked by exact equality in `runs/messages.ts` and `runs/fork.ts` to decide whether to auto-title from the first message.
  - `PERSONAL_NAME = 'Personal'` in `apps/daemon/src/domain/projects.ts`.
  - `STOPPED_TOOL = 'Stopped before it finished'` in `packages/protocol/src/domain.ts`: Written directly into persisted stream items and `SetupError`/`WorkspaceError` messages.
  - `Orchestrator 01` (`Run.name` in `runs/service.ts` and `fork.ts`), `The daemon restarted; N run(s) were interrupted` (`runs/service.ts`), `It failed without saying why` (`runs/notices.ts`), `The sub-agent failed` (`runs/native.ts`).
- **Command / HTTP / Git errors (`apps/daemon/src/errors.ts`, `http/routes.ts`, `git/*.ts`):**
  - `CommandError` (`invalid`, `unauthorized`, `not_found`, `conflict`, `unavailable`, `internal`) and `TooLargeError` carry free-form English `message` strings (no i18n error-subcode enum today), which the renderer often shows directly in toasts or alerts.

### 5. Shared UI packages (`packages/components`, `packages/file-manager`, `packages/lib`, `packages/constants`)

- **`packages/components`:**
  - Uses `react-aria` (`^3.48.0` / `3.53.1`) and `react-aria-components` (`^1.17.0` / `1.22.1`), which rely on React Aria's `I18nProvider` for built-in ARIA announcements, `Select`, `TagGroup`, `Table`, `Toast`, `GridList`, and `DatePicker` strings (and already ships 30+ locales including `en-US`, `es-ES`, `ru-RU` in `node_modules/react-aria-components/i18n/`). Currently, neither `apps/desktop` nor `apps/web` renders `<I18nProvider>`.
  - Hardcoded English strings inside `@clowdy/components`: e.g. `Select.tsx` (`Nothing found`), `ConfirmModal.tsx` (`Unsaved changes`, `Discard them, or go back and save`, `Discard changes`, `Go back`, `Confirm`, `Cancel`, `Something went wrong. Please try again.`), `ModalTitle.tsx` (`Close`), `Toast.tsx` (`Close`, `Progress`), `Tag.tsx` (`Remove`), `TabStrip.tsx` (`Unsaved changes`), `Loader.tsx` / `Spinner.tsx` (`Loading`), `MermaidDiagram.tsx` (`Copy code`), `MarkdownToolbar.tsx` (`Formatting`, `Text style`, `Link`, `URL`), `MarkdownEditor.tsx` (`Front matter`), `Attachment.tsx` (`Retry ...`, `Remove ...`), `DiffStat.tsx` (`No line changes`, `${added} added`, `${removed} removed`).
- **`packages/file-manager`:**
  - Small surface (~17 files with copy): `FileManagerView.tsx` (`Filter files`, `Hide the file tree`, `Show the file tree`, `Resize the file tree`, `Couldn’t list the folder`), `EditorArea.tsx` (`Rich text`, `Preview`, `Binary file`, `Too large to open`, `Open file`, `Select a file from the tree`), `ExplorerMenu.tsx` (`File actions`, `Files actions`, `Show hidden files`, etc.), `Explorer.tsx` (`You can undo this.` / `This can’t be undone.`), `FileOperations.ts` (`Enter a name`, `Couldn’t rename ...`, `Couldn’t list files`, `Items with the same name can’t move into one folder`, `The copied items no longer exist`), `FileManager.ts` (`Nothing to paste`), `extensions.ts` (`Fold line` / `Unfold line`).
- **`packages/lib` & `packages/constants`:**
  - `packages/constants` has zero user-facing copy.
  - `packages/lib` has `date.ts` (`Today`, `Yesterday`, `Just now`, `5m ago`, `3h ago`, `2d ago`), `string.ts` (`plural`), and `errors.ts` (`Unknown error`).

## Constraints and rules

1. **Product copy rules (root `AGENTS.md`):**
   - Single-sentence or phrase UI text (labels, descriptions, hints, placeholders, notes, empty states, toasts, errors, daemon `detail`, setting descriptions, sign-in messages) ends **without a period**; only multi-sentence text keeps periods.
   - Avoid decorative middle dots; separate independent metadata with layout or ordinary punctuation.
   - Interactive list rows must use `@clowdy/components/List` (`Menu`, `ListBox`, `GridList`).
   - Language of the repository/code/comments/commits remains **English** even after adding app localization.
2. **Design & layout rules (`DESIGN.md`, `packages/components/AGENTS.md`):**
   - Compact 13px body (`--text-md`), tight header/sidebar geometry (`SidebarLayout` 220–480px left column; `FILE_MANAGER_MIN_WIDTH` 574px; `panelWidth` 280px+); Russian and Spanish strings are typically 15–35% longer than English and will test truncation (`truncate`, `Text`, `Tab` `overlayClose`, `Select` triggers, `SettingsLayout.Row` labels).
3. **Import boundaries (`biome.json`):**
   - `packages/file-manager/**` may import **only** `@clowdy/components`, `@clowdy/icons`, and `@clowdy/lib` (any other `@clowdy/**` workspace package is a Biome lint error).
   - `packages/file-manager/src/**` excluding `src/react/**` is strictly DOM-free and React-free (`noRestrictedImports` forbids `react`, `react-dom`, `mobx-react-lite`, `@clowdy/components`, `@clowdy/icons`; `noRestrictedGlobals` forbids `window`, `document`, `navigator`, `localStorage`, etc.). Therefore, core modules like `FileOperations.ts` and `FileManager.ts` cannot use React hooks or `navigator.language` directly — they must receive translated strings/callbacks via options or import a pure helper from `@clowdy/lib/<subpath>`.
   - `apps/daemon/**` may **not** import the root `@clowdy/lib` (must use subpaths like `@clowdy/lib/<module>` because root `@clowdy/lib` pulls in React/DOM).
4. **OTA bundle vs. Electron shell (`apps/desktop/scripts/bundle.ts` & `main-bundle.ts`):**
   - OTA bundles (`bundle-<version>.tar.gz`) update `renderer/`, `daemon/`, and `system-skills/`.
   - Electron `main/` and `preload/` are part of the installed shell (`electron-builder`) and only update on full shell releases. If Electron main holds translated strings, shipping a new language or fixing a main-process translation requires a shell release unless main receives localized labels from the renderer/bundle or ships only minimal shell-boot strings.
