# Stage 8 interface review (Claude Opus)

Visual and copy lane of `CLO-674`, on integrated `de81b74cb`, branch
`kachurun/opus-final-interface-and-product-copy`, macOS, December 8, 2026.
The canonical plan and task status remain parent-owned.

## How the screens were seen

- Web: production build of `apps/web` served by `startBackend` from this
  worktree on loopback port 5374, with a temporary SQLite store seeded by
  `/tmp/clo674-ui/server.ts`: two Organizations, an administrator, an All Spaces
  member, a Selected Spaces member, a person with a setup link, four Spaces (one
  archived, one with a long name), two AI members (one archived), pending and
  revoked invitations. Synthetic accounts only; the store is deleted on stop.
- Installed Chrome, headless through Playwright (`/tmp/clo674-ui/shoot.mjs`),
  62 scenes: 1440 and 390 CSS px, light and dark for the main pages; loading,
  error, empty, read-only (member), restricted (Selected Spaces member),
  archived, missing Space, invalid invitation, desktop consent signed in and out,
  incomplete desktop request, and Back after in-app navigation. Each scene
  checks horizontal overflow and page errors.
- Native: hidden Electron through `apps/desktop/scripts/screenshot.ts` on the
  fixture renderer (`?fixtures=static`), Vite started from `apps/desktop`:
  Backends (light, dark), Spaces list, shared Space settings (light, dark),
  local Space settings, Add backend dialog.

Evidence (outside the repository): `/tmp/clo674-ui/before/*.png`,
`/tmp/clo674-ui/after/*.png`, `/tmp/clo674-ui/native-before/*.png`,
`/tmp/clo674-ui/native-after/*.png`. Images were inspected, not only captured.

## Observed before the fixes

Web (screenshots in `before/`):

1. Account page and desktop consent overflowed at 390 px (`account-390-*`,
   `desktop-signedin-390`): the sign-in card, sized for the empty page, was
   embedded centred inside the administration content.
2. Desktop consent showed the whole account page under it: 20 session rows,
   Refresh session, Sign out and Revoke all access (`desktop-signedin`). The
   account to confirm was a UUID (`Account: 900e…`), as was `Backend: 6bab…`.
3. Sessions were listed by truncated UUID with seconds in the date.
4. Fields had no visible labels: sign-in, setup, invitation, the new Space name,
   the Space name and all three AI member fields (empty for a new member)
   relied on placeholders or `aria-label` only (`overview-admin-*`,
   `space-profile-new`).
5. Invitation acceptance showed the Organization UUID, a filled card nested in
   a bordered card with inputs of nearly the same tone, and three stacked
   buttons of different widths (`invite-signedout`, `invite-register`).
6. Overview page titled "Organization" with "Manage the people and shared
   policy of this Organization", while it showed only Spaces; each Space row
   ended in its UUID, which truncated names at 390 px; rows had no visible
   affordance; a footer said Organizations are provisioned by the server
   administrator.
7. People: "People" heading repeated under the page title with the button
   glued to it; "Member — 1 selected Spaces"; Manage and Refresh as
   text-only (`filling`) buttons; invitation rows "pending — 2 selected Spaces —
   expires 09/12/2026, 17:12:12" with uneven row heights; remove flow showed a
   ghost button, a sentence and a second danger button at once.
8. Space page: "Space settings" title, the Space name as a second heading and
   "Space ID: …" above an unlabeled name field; "Effective settings" as plain
   `key: value (source)` lines; Save AI member not primary; "Close profile".
9. Content and inputs stretched to 1150 px at 1440 px width; sidebar text and
   list labels started at different insets.
10. Navigation bug: Back to an address without `organization` (the page after
    sign-in, or a fragment change) showed "No Organization access" and "Member"
    for an administrator (`invite-signedin`).
11. After authorizing a desktop or accepting an invitation, the success notice
    lived only on the account page, so the person landed on the Spaces page with
    no confirmation; the desktop request stayed in the address.
12. Copy: "Personal backend preferences", "Space overrides", "Use Default to
    clear an override", "Read only — Organization admins…", "Account
    preference", "Admin", "Organization admin", "Loading policy…" on settings
    that are not all policy.

Native (in `native-before/`):

13. Manage backend, Sign out, Retry and the Spaces list Configure read as plain
    text until hovered.
14. This computer showed a permanently disabled Manage backend and "— Settings
    on this computer"; local Spaces showed a Web administration card with two
    permanently disabled buttons.
15. The shared Space card said "Design team, Website" (backend name and Space)
    next to "Manage Organization"; the policy section was "Team policy",
    against Organization everywhere else.
16. The Add backend dialog's "Use a member credential instead" inherited the
    dialog's larger type and read as plain text.

## Changes

Web (`apps/web/src`):

- `AuthCard.tsx` (new): one card for sign-in, setup, invitation and consent,
  float plate as Settings cards, `FormField` labels, full-width actions.
  `App.module.css` removed.
- `App.tsx`: one view per state (checking, sign-in, setup, consent,
  finished); consent shows the account name from the directory (falls back to
  the ID) and only the code and the two actions; a finished card after
  authorization, invitation acceptance and dismissing a request, which also
  drops the request from the address; the account page uses Settings sections
  (Account with Sign out and Sign out everywhere through `ConfirmButton`,
  Browser sessions, Desktop sign-ins, Your preferences), dates without seconds.
- `InvitationAccept.tsx`: "Join <Organization>", Role and Spaces as a short
  list, no ID, labeled fields, consistent full-width actions, an explanatory
  unavailable state.
- `administration/Administration.tsx` and `.module.css`: sidebar aligned with
  its list (Settings' `md` list, press to navigate, Spaces stays selected on a
  Space page), content held at `--content-width`, page title is the Space name
  on a Space page, bordered Refresh, error state with Try again, fallback to the
  first Organization (fixes 10).
- `Spaces.tsx`: Active/Archived section with a Show archived switch, rows with
  Manage or View, New Space as a labeled row; Space page as a Space card (Name
  with Rename, Archive through `ConfirmButton` or Restore, Space ID), archived
  chip.
- `AiProfiles.tsx`: section action Create AI member, archived chip, editor card
  with Name, Role and Instructions labels, primary Save.
- `People.tsx`: Members section with Invite person, summaries "Administrator",
  "Member, all Spaces", "Member, 1 Space"; invite and manage as Settings rows;
  Remove from Organization through `ConfirmButton`; invitation link with
  `CopyButton`; invitations two-line with state and expiry.
- `Policy.tsx`: "Inherited" for the unset choice (as native), sections "Your
  preferences", "Space preferences", "Organization policy" with one line on
  where they apply; "In effect" as a card in editor order.
- `time.ts` (new): one date format without seconds.

Native (`apps/desktop/src/renderer/features`):

- `backends/ManageAdministration.tsx`: bordered, optional disabled reason.
- `backends/BackendsPage.tsx`: bordered text actions; no Manage backend and no
  "Settings on this computer" for This computer; disabled reason for offline
  or signed-out backends.
- `backends/SharedPreferences.tsx`: no Web administration card for local
  Spaces; "Opens <backend> in your browser"; Organization policy.
- `backends/BackendDialog.tsx`: the credential toggle at small type with an
  underline.
- `settings/projects/ProjectsPage.tsx`: bordered Configure.

No auth, session, CSRF, role, scope or backend behavior changed. Native editors
remain.

## Review

An independent code review of the diff (separate agent, read-only) found no
blocking defects and confirmed CSRF on writes, consent by code and button,
invitation token in memory, unchanged endpoints, intact epoch guards, role
gating and no early return before hooks. Fixed from its findings: StrictMode
flash of the sign-in card before the first session check, errors hidden on
the confirmation card, "Inherited" on personal preferences (now "Default"),
two-sentence errors without final periods, a duplicate row action on Spaces,
"Sign in first" for refused credentials, the AI member editor heading changing
while typing, native "Space" source renamed "Space preference". The browser
pass then showed a refused invitation acceptance (409, already a member)
reported as a connection problem; it now names the cause, with a test.

## Checks

On the committed tree (`f277cc0d8`), macOS, all exit 0:

- `bun run --cwd apps/web test`: 32 tests, including the Back-navigation
  regression test (fails without the fallback, passes with it) and the refused
  acceptance message
- `bun run --cwd apps/web typecheck`; `bun run --cwd apps/web build` (existing
  large chunk warning)
- `bun run --cwd apps/desktop test -- src/renderer/features/backends src/renderer/features/settings/projects`:
  198 tests
- `bun run --cwd apps/desktop typecheck`
- `bunx biome check apps/web/src apps/desktop/src/renderer/features/backends apps/desktop/src/renderer/features/settings/projects/ProjectsPage.tsx`: 62 files
- `git diff --check`
- `node /tmp/clo674-ui/shoot.mjs /tmp/clo674-ui/after`: 64 scenes, no
  horizontal overflow, no page errors. One scene (`invite-conflict`) could not
  press Accept because the previous scene had used that invitation; its capture
  shows the unavailable invitation card instead. The refused acceptance
  message is covered by the unit test.
- Native screenshots re-taken after the changes, including the Add backend
  dialog.

No full suite was run.

## Follow-up before acceptance

The parent asked to close four points from Remaining. All four are done.

- Narrow navigation (`Administration.tsx`, `.module.css`): under 640 px the
  sidebar becomes a two-row header. The first row holds "Clowdy" and the host,
  which is cut with an ellipsis. The second puts two selects side by side,
  Organization and Page. Page lists the same items as the sidebar list.
  Choosing Spaces on a Space's page goes back to the list. The list and the
  account footer are hidden at that width; Your account shows who is signed
  in. Content starts at about 88 px, down from 293 px. On wide pages the Page
  select is `display: none`, so it is not in the accessibility tree; the
  scene `wide-no-page-menu` checks that.
- AI members (`AiProfiles.tsx`): anyone who cannot change a profile (a member,
  or an administrator of an archived Space) reads Role and Instructions as
  text in a `<dl>`, with line breaks kept and Close as the only action. No
  field or Save is rendered. The section description says why ("Only
  Organization administrators can change them." or "Restore this Space to
  change them."). The test asserts the text, no fields, Close only, the
  reason and no writes, for both cases.
- Wording: web and native use the names of the desktop's own settings
  ("Clowdy attribution" on Source Control, "Reduce usage at" and "Stop usage
  at" on Delegation) and one value format, `Workflows on, reduce at 80%, stop
  at 100%`. Row descriptions read `<source>: <value>` (`Default: On`). Native
  "Your preferences" now calls the unset choice "Default", as the web does,
  because nothing lies under a personal preference except the default. The
  chat activity line "Pull request attribution enabled" was left alone
  because it is outside this lane.
- This browser: `GET /auth/sessions` adds `current: boolean`, which is true
  for the session the request came with (`authHttp.ts`, the protocol type,
  `backend-auth.test.ts`: two logins, each list marks only its own session,
  and rows hold only `id`, `expiresAt` and `current`). There is no schema
  change and no new data. The web lists the current session first as "This
  browser", then the others latest first as "Browser session" with their end
  time. The Revoke buttons are named "Revoke this browser", "Revoke browser
  session until <time>" and "Revoke desktop sign-in with no expiry". IDs are
  not shown or used in accessible names. The App test checks the order, that
  no ID reaches text or an `aria-label`, and that each Revoke still sends its
  own ID to the same endpoint.

Checks: `bun run --cwd apps/web test` (34), web typecheck and build;
`bun test test/backend-auth.test.ts --timeout 20000` in `apps/daemon` (11
pass), daemon and protocol typecheck; `bunx vitest run
src/renderer/features/backends` in `apps/desktop` (118), desktop typecheck;
Biome on the 12 changed source files; `git diff --check`. Screens:
`node /tmp/clo674-ui/shoot.mjs /tmp/clo674-ui/followup` took 73 scenes, all at
390 px and 1440 px, light and dark. Nine of them are new: two sessions, the
member AI member view at narrow and wide, the Page menu open for an
administrator and a member, Space back to Spaces, Spaces to Policy, and no Page
menu on wide pages. `invite-conflict` fails for the known ordering reason:
the scene before it uses up its invitation. The native shared Space settings
were captured again in light and dark (`/tmp/clo674-ui/native-followup`).

## Remaining

- Sessions show only "This browser" or a time. No device, browser or creation
  time is stored, so two other sessions differ only by their end time, which
  is seven days after sign-in. Naming them needs session metadata, which this
  follow-up was not allowed to add.
- Invitation acceptance answers 409 both when the account is already a member
  and when the invitation was used or withdrawn meanwhile; the page can only
  name both causes. A distinct error code would let it say which.
- Revoked, accepted and expired invitations stay in the list in creation order
  (no history or filtering, as asked).
- Members still see the Space and Organization preference selects disabled at
  reduced opacity, as in Stage 6. Only AI members were changed to text.
- AI member fields keep their `aria-label` ("AI member name") next to the
  visible "Name" label; tests select by it. The accessible name contains the
  visible text.
- Not seen: OS browser opening from the desktop, real Electron sign-in waiting
  state (no signed-out fixture), TLS, Windows, Safari and Firefox, the
  "account created" invitation state, packaged service assets.
