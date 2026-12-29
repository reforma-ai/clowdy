# Cross-organization Space navigation

Feature task `CLO-1068`.

The organization switcher sets the active organization. The Space controls, keyboard shortcuts and sidebar swipe read the organization's filtered Space list. Selecting a known Space already switches its organization. Preparing the next Space and validating history also use the organization filter, which would block a swipe or history move across that boundary.

- [RootStore](../../../packages/app/src/stores/RootStore.ts) owns accessible Spaces, saved order, active organization and selection.
- [SpaceSwitcher](../../../packages/app/src/features/agents/SpaceSwitcher.tsx) provides scrolling tabs and the vertical rail. [ProjectSelect](../../../packages/app/src/shell/ProjectSelect.tsx) provides the shared selector menu.
- [ProjectSidebar](../../../packages/app/src/features/agents/ProjectSidebar.tsx) provides horizontal swipe and the dots in selector mode. Compact mode always uses the selector and dots.

Spaces settings already uses the full account directory. The new navigation uses the same accessible Spaces and retains the active organization for scoped actions. Check horizontal and vertical scrolling and a real cross-organization switch in the app fixtures.
