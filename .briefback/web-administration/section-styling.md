# CLO-750 section styling

Implemented in the shared worktree on base `62271e511`, with concurrent routing and transport changes left intact. No commits, deployment or app restart.

Read all four supplied Retina references. Queried actual Reforma Front Team, Billing, Settings, WorkspaceLayout and Sidebar through CodeGraph first; inspected their CSS read-only. WorkspaceLayout uses 96px/64px padding (64px/48px below 960px); Team and Settings cap at 860px; PageTitle uses 56px bottom spacing. Team cells use 20px horizontal padding and 16px vertical padding. Settings uses surface cards, 24px stacks and 20rem controls.

The web shell now uses a left-aligned 860px column, 260px sidebar, 36px heading and source-derived spacing. Web-only AdminSettings wrappers give existing cards surface backgrounds and 20px insets, with 80px setting rows. Existing Spaces, Policy and AI member controls use 36px buttons. CreateOrganization uses a scoped surface form. App/account consumes the wrapper through CLO-749 integration; desktop components are unchanged.

People uses the shared Table with Avatar and role/access Chip, keeping Manage and invitation/removal flows. Narrow rows stack member identity above role/actions, so Manage remains visible. Other interactive lists retain shared List components. BackendUser has no email/avatar URL field; initials and names use existing data rather than fabricated account metadata.

## Checks

- Focused Vitest: People, Spaces and AiProfiles, 3 files / 10 tests passed, exit 0
- Web typecheck passed, exit 0 after routing adopted AdminSettings Page className support
- Scoped Biome check passed, exit 0
- Web production build passed, exit 0; existing large-chunk warning remains
- Independent review passed; reviewer removed unused CSS, checked scoped lint/typecheck
- Chrome fixture at 1718×1035 (reference CSS dimensions) and 390×1035: People, Spaces, Space detail, Policy and account captured with mocked auth responses, no document horizontal overflow
- [Archived screenshots and fixture](https://github.com/reforma-ai/clowdy/tree/060bb1b9c6ce26c47f7bc14c2016c7cfc3127f96/.briefback/web-administration). Additional profile editor and invitation forms captured at both widths
- Visually inspected desktop People/Spaces/Policy and narrow People/detail/account; fixed initially clipped narrow Manage actions and recaptured

## Integration notes and limits

CLO-749 owns App.tsx, Administration.tsx, Pages.tsx and routing. This section thread changed none of them. The account import was coordinated explicitly. Parent should integrate a page-header action slot to move Invite person beside the page title and remove the redundant Members section header if exact Team vertical matching is required: current table begins around y240, while reference Team begins around y195. The action remains available beside Members pending that shell adjustment.

These screenshots exercise fixtures, not a deployed backend. Live mutations, screen-reader behavior, email/social provider gates and long translated labels were not checked. No billing or other unrelated functionality was introduced. Parent owns final integration and acceptance.

Parent integration: Invite person now uses a React portal into the authorized People page header, with the reference contrast button and no redundant Members heading. Organization selector has the reference avatar and transparent trigger; refresh remains beside the page action. Reran all 78 web tests, typecheck, lint and production build (exit 0); backend page serving tests 3 passed. Final screenshot fixtures at 1718×1035 and 390×1035 cover each page and invite/profile forms, no document horizontal overflow. Parent inspected the final People desktop and mobile views. Chromium navigation check passed after integration.
