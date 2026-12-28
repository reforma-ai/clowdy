# Organization settings

Feature task `CLO-1061`.

Spaces already lists all accessible Spaces and groups them by organization when several are present. Organizations currently shows one organization's details by default and puts the picker in the header. Personal has a note about inviting teammates in its identity card. The People section and invitation actions are available to administrators of team organizations.

- [Organization settings](../../../packages/app/src/features/settings/organization/OrganizationPage.tsx) renders the picker, people and organization Spaces from the signed-in directory.
- [Spaces settings](../../../packages/app/src/features/settings/projects/ProjectsPage.tsx) uses the shared settings layout for a list and a nested detail pane. Space links and permissions use the existing directory.
- [Settings window](../../../packages/app/src/features/settings/SettingsWindow.tsx) controls the Projects breadcrumb. The desktop organization switcher and browser administration links can open a specific organization. Browser links can supply a short ID.

The current organization page has no cross-organization settings. The revised section will open on the organization list. Use the shared settings tests and Electron fixtures to check the list, details and transitions.
