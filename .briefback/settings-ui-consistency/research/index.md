# Desktop Settings consistency audit

The audit covers all 17 Settings pages in the macOS desktop renderer, including Personal, local and shared Space details. It compares placement, sizing, emphasis, spacing, typography, row and card treatment, and common feedback states. The research includes the AI members and MCP example from the screenshots.

## Findings

- **Add actions have three placements.** Spaces, Backends and Machines put their 30 px contrast action in the page header. MCPs and local Space folders put the same size and emphasis below their list. Delegation uses the same placement with a quieter button. AI members is the outlier at 36 px and full width inside the card.
- **Record actions have different visibility rules.** AI members keeps a filled Edit button visible. MCP servers use a subtler Edit button that appears on hover or focus. Space and folder cards have their own trailing controls, and Delegation keeps a ghost Configure action visible. The AI member and MCP forms share their shell and primary action styling, while only MCP includes a footer Cancel.
- **Density and control widths vary inside the same shell.** Shared card rows use 16 px padding. Provider options combine custom insets with divider spacing, and tool/card stacks have different gaps. Files aligns its program selectors at 224 px, MCPs and Skills align their scope controls at 240 px, and most Chat and Notifications selectors hug their values. Local and shared settings use different widths for the same branch-prefix field.
- **Skills and MCPs already look like related catalogs.** Both use scope selectors, compact switches, and warning lists. Their empty presentations differ when the same Space has no entries. MCPs keeps a bordered card, Skills leaves the message unframed, and AI members shows an add-only card. Recoverable errors also vary between shared alerts, plain text and a full-width row footer.

## Existing components

`SettingsLayout.Section`, `Card`, `Row` and `Block` already define the shared shell, spacing and labeled controls. The strongest reuse candidates are the trailing actions for a collection, the shared catalog presentation in Skills and MCPs, and provider or CLI identity rows. Existing list and sortable primitives already supply interaction where rows open another view or support reordering. Semantic differences such as scope selectors, sign-in, and destructive confirmation matter when choosing defaults.

## Evidence

- [Section-by-section source audit](source-audit.md) covers every sidebar page, nested Space views, local style values, conditional states and source references.
- [Electron observations](electron-audit.md) records measured controls, empty states, form differences and narrower-window behavior.

The audit covers Chromium in isolated macOS Electron using development fixtures. Native integrations used stand-ins for rendering. Windows, the packaged app, real account operations and every transient hover/loading/error combination were outside the visual run. The source review covers additional conditional states.
