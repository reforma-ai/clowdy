# CLO-749: Web administration routes

Implemented without commit, deployment or restart. CodeGraph inspection of Reforma `apps/in/src/pages/Router.tsx` established BrowserRouter, central Routes and nested shell/page components. Clowdy now follows that pattern in `Router.tsx`, `Administration.tsx` (Outlet layout) and `administration/Pages.tsx` (dedicated pages).

Canonical routes: `/organizations`, `/organizations/:organizationId/spaces`, `/organizations/:organizationId/spaces/:spaceId`, `/organizations/:organizationId/people`, `/organizations/:organizationId/policy`, `/account`. Root/old query URLs redirect with replacement. React Aria RouterProvider connects sidebar/account hrefs to router navigation. Removed duplicated history/popstate tracking. Existing auth paths and capability gates remain.

Unknown organizations show access denial instead of selecting an accessible organization. Space lookup checks its organization; people controls require administrator role. Fragments are scrubbed before router initialization. Auth return targets accept only local administration path patterns; signup/email/social completion preserve deep links. Social return storage is consumed once. Desktop query parameters survive sign-in and consent remains explicit; query cleanup uses router replace.

Daemon HTML fallback only matches explicit page patterns for GET/HEAD; other paths/methods retain API guards. No backend feature changes.

Dependencies installed with normal minimum release age, no override: react-router-dom ^7.13.2 resolved 7.18.7; direct react-aria-components ^1.17.0 resolved existing 1.22.1. bun.lock and generated THIRD-PARTY-LICENSES.md updated. License generator exits 0 with existing khroma missing-license warning.

## Evidence

Base revision: 62271e511b6268bc14c6cfef2e545d99a8337197, plus uncommitted routing changes and concurrent unrelated work.

- Web `bun run test`: 11 files, 78 tests passed, exit 0. Synthetic fixtures cover migration, organization/Space scope, member access, account navigation, safe return parsing, social deep-link/external-return handling, existing desktop consent/fragment/capability checks. No provider calls
- Web `bun run typecheck`, `bun run lint`, `bun run build`: exit 0; build warns about large chunk
- Daemon `bun test test/backend-web.test.ts --timeout 20000`: 3 tests, 92 assertions, exit 0; real fixture backend GET/HEAD deep-link serving and rejected methods/path fallback
- `bunx biome check apps/daemon/src/backend/web.ts apps/daemon/test/backend-web.test.ts`: exit 0
- `./clowdy licenses`: exit 0

Live browser acceptance remains unverified. Clowdy computer CLI returned unavailable tab inventory and failed action; fallback browser reported its tab was not visible. Temporary isolated synthetic fixture server stopped. Parent must verify deep links/back/forward/refresh in the visible localtest browser after integration.

An accidental root test invocation passed protocol tests then stopped at existing system-skills validation (`clowdy task start` not recognized). Reviewer reports accidental root typecheck errors in existing daemon tests. Neither counts as a completed full check.

## Style handoff

No Administration.module.css edits. Existing shell classes retained; organization selector is top control when present, redundant domain/admin headers and organization title breadcrumb removed. Mobile/no-org controls retained. Account content remains the App.tsx callback used by AccountPage and now uses the styling thread's AdminSettings primitive with `adminStyles.account`. No new routing CSS classes. Styling thread owns CSS, AdminSettings and existing content component styling.

The shell exposes `#admin-page-action` beside the title only on the authorized People page. The styling thread can portal its existing invite action there; People content remains under that thread's ownership. Refresh remains available. The slot adds no CSS class. Invite relocation is not yet integrated.

Parent Chromium acceptance: disposable Vite server on 127.0.0.1:5286 and intercepted synthetic auth endpoints. A legacy People query link initially redirected again to Spaces. Fixed `LegacyRedirect` to read router location rather than mutable window location. After the fix: legacy People URL canonicalizes, sidebar navigation to Spaces, Back to People, Forward to Spaces, reload, Space detail navigation and reload, and account navigation all passed with no page errors (exit 0). No real backend credentials or provider calls. Temporary server stopped.
