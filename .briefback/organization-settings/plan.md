# Organizations settings list

Keep Organizations as a separate Cloud settings section. The top level shows the organizations the account can access, with a Contrast create button below the list. The detail view shows People before Spaces and uses the shared back navigation.

Feature task `CLO-1061`. See [current behavior](research/index.md).

The user chose a separate Organizations section. Personal will show a People section that explains where invitations are available. Put organization-specific controls in the detail view and keep the Spaces settings entry. Cross-organization settings can appear on the list when there are any to expose.

## Organization navigation

Task `CLO-1062`. Use the existing SettingsLayout pane and GridList. Update the settings selection and verified directory lookup in SettingsWindow, UiStore, RootStore and the organization settings slice.

- [x] Open the list from Settings, with creation beneath it
- [x] Open the correct pane from a row, a creation result or a direct link, and return using the breadcrumb
- [x] Keep the settings selection independent of the active organization in the main window

## People availability

Task `CLO-1063`. Depends on the organization navigation. In the organization detail pane, show the existing People controls for team administrators and explain availability for Personal and members. Keep each organization's Spaces below People.

- [x] Personal explains that team organizations support invitations
- [x] Team administrators can still invite people and see pending invitations
- [x] Non-admins see their access limitation

## Verification and delivery

Task `CLO-1064`. Depends on both UI stages. Update the existing settings tests for list and direct-entry flows. Run focused checks and inspect the rendered Electron settings at wide and compact widths before delivery.

- [x] Verify list, back navigation, creation, direct links and People visibility
- [x] Record focused automated and visual checks

The four affected app test files passed 203 tests, and the WebWorkspace suite passed 5 tests. App type checking and Biome on the changed code and translations passed. The Electron fixture showed the list and detail views at 1260, 430 and 390 CSS pixels in both themes. The creation button and list share a left edge and have a 24px gap. Review also checked that leaving a section clears an unresolved Space link.

Delivery is tracked on `CLO-1064`.
