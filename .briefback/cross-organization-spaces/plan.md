# Cross-organization Space navigation

Feature task `CLO-1068`. See [research](research/index.md).

The user chose one continuous row of Spaces in the header with light organization boundaries. Use the same sequence across the vertical rail, selector, pager, sidebar swipe and Space shortcuts, including the compact shell. Keep Personal first and honor saved order within each organization. The user later chose to remove the organization menu from the header. Manage organizations in Settings and choose an organization for a new Space in the Add Space form.

## Shared navigation order

Task `CLO-1069`. Update the shared Space order in `RootStore.ts` and allow `NavHistory.ts` and sidebar previews to resolve accessible Spaces across organizations. Keep current organization-scoped actions and selection defaults. Verify selection, the swipe gesture, hidden Spaces and history.

- [x] The order is independent of the current Space and organization
- [x] The sidebar can preview and switch across an organization boundary
- [x] History and existing Space shortcuts work across organizations

## Navigation controls

Task `CLO-1070`. Depends on the shared order. Render the boundaries in `SpaceSwitcher.tsx` and `ProjectDots.tsx` and use the shared menu in `ProjectSelect.tsx`. Preserve the active marker, scrolling, context actions and mobile navigation.

- [x] Tabs, rail, selector and pager all include visible Spaces in the same order
- [x] Organization boundaries and the active Space are visible
- [x] Add and manage Spaces are accessible on desktop and mobile

## Verification and delivery

Task `CLO-1071`. Depends on the navigation controls.

- [x] Run focused store and app tests, lint and type checking
- [x] Inspect desktop tabs, rail and desktop and mobile selector and pager in Electron

The final navigation run passed 282 tests across 10 app test files. A separate run passed 353 tests across the selector, settings and Agents screens before the review fixes. App type checking and scoped Biome passed. In Electron, the desktop tab and rail each switched to another organization, a touch swipe at 390 CSS pixels crossed the boundary, and the mobile selector retained Manage spaces. At 800 CSS pixels a selected tab at the end of a long row scrolled fully into view. Review fixed the two Personal Spaces sharing shortcut 0 and preserved the header add action in organizations without regular Spaces.

Delivery is tracked on `CLO-1071`.
