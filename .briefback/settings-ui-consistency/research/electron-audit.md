# Electron observations

## Coverage

I rendered the application from the worktree in a hidden Electron window with a temporary profile and the repository's in-memory fixture daemon. I measured computed CSS and layout in the renderer at default zoom. The primary light run captured every page below the header as needed, including the full Shortcuts table. A second window size exercised wrapping and a dark run compared color treatments on selected pages. No real settings profile, accounts, files, system permissions or browser import operations were used.

| Run | What rendered |
| --- | --- |
| Light, 1440 × 1000 window | Appearance, Chat, Dictation, Notifications, Files, Browser, Source Control, Shortcuts, Spaces, Backends, Machines, Providers, Delegation, Skills, MCPs, System Access and About |
| Expanded fixture states | Personal Space, local Space without and with a member, shared Space with its preferences, expanded provider Advanced, Dictation with model and microphone, Browser with Downloads, Browsing data and sample import profiles, macOS System Access with mixed permissions, managed MCPs in global and Space scope, and a Space with empty Skills and MCP lists |
| Narrow light, 930 × 760 window | Appearance, Shortcuts, Providers, Skills, MCPs, System Access and populated local Space |
| Dark, 1440 × 1000 window | Appearance, Source Control, Providers, Skills, MCPs, System Access and populated local Space |

The worktree advanced from `e88c8ad90` to `9008f2d91` during the audit. Concurrent changes increased MCP folder-header vertical padding from 8 to 12 px, changed shared rail focus styling and added a muted **No MCPs** label for a provider config with no entries. The later Car Rental scoped MCP inspection showed the revised header and the new label. The app ran from its Vite renderer at an isolated loopback port, with a temporary Electron harness derived from `apps/desktop/scripts/screenshot.ts`. The completed audit passes exited 0 and reported zero renderer errors.

## Measured action differences

Values are CSS pixels. Colors are computed at rest in light mode. Widths reflect the sample content and the wide window.

| Surface | Placement and size | Appearance |
| --- | --- | --- |
| Spaces, Backends, Machines | Trailing page-header Add, 30 px high | Filled contrast, dark `rgb(27, 28, 29)` |
| Local Space folders | Left-aligned **Add to space…** below the cards, 125 × 30 px | Filled contrast |
| MCPs | Left-aligned **Add MCP server** below the card, 133 × 30 px. The adjacent **Open mcp.json** or **Copy mcp.json path** is 6 px away | Filled contrast for Add. Transparent outlined secondary for Open or Copy |
| Delegation | Left-aligned **Add custom role** below the card, 133 × 30 px | Filled secondary, warm neutral `rgb(233, 231, 223)` |
| AI members | Centered **Add member** inside the card after the divider, 938 × 36 px. It shrinks to 500 × 36 px in the narrower window | Transparent at rest, muted background on hover. The effective computed radius is about 15.7 px, versus 12.6 px for the compact buttons |
| AI member Edit and Space Backend Change | Trailing 30 px actions | Filled secondary and always visible |
| MCP server Edit and System Access Open actions | Trailing 30 px actions. MCP reveals Edit on hover or focus within the row | Muted ghost secondary, `rgba(98, 64, 29, 0.05)` at rest when visible |
| Local Space Worktrees and Danger zone | **Manage worktrees** and **Remove space** are 36 px | Worktrees is filled secondary. Remove space is filled danger, with reduced emphasis while disabled |
| About resource actions and MCP provider path controls | About uses 30 px buttons. MCP's provider paths are underlined inline controls with a measured 14 px box height | Both sit in otherwise standard cards, with very different target sizes and visual emphasis |

Dark mode preserves the hierarchy. MCP Add switches to a light contrast fill, while the AI member button remains transparent at rest and its Edit gets a dark secondary fill.

## Card density and alignment

- Standard labeled rows in Chat, Files and Notifications were about 66 px high with 16 px all-around padding and a 2 px text gap. A divided row adds a 1 px rule. Shortcuts uses the same 16 px padding, with title-only rows measuring about 50 px. A taller row is expected when it has helper text, a chip, or a larger control.
- Provider option rows apply custom vertical padding inside the CLI card. Claude Code Memory measured 34 px with zero top and bottom padding on the row itself. The next row had 12 px top padding and measured 47 px. That card mixes tightly stacked options with larger identity, usage and Advanced blocks.
- Files program select and Dictation microphone controls use 224 px. The Skills and MCP scope selectors both measured 240 × 30 px. The local Space name input moves below its label in the narrower window, while the AI member row keeps Edit at its right edge.
- Appearance's larger preview controls wrap under some labels at the narrow width, while shorter two-choice groups still fit beside their labels. Provider identity actions move under the text block. MCP's scope and Add actions remain on their respective lines and the sample server command wraps. The measured content scrollports had no horizontal scrolling in the sampled pages at either size.

## Empty states and add dialogs

- In Personal scope, Skills shows **No skills found in Personal** without a card. MCPs shows its empty server and provider-config messages inside two cards. Its Add action remains below the first card. An empty local Space shows only **Add member** inside the AI members card.
- In the two open dialogs, both shells have a close icon, a nominal 480 px width, matching 36 px outer height for single-line fields and a 36 px orange submit button. **Add MCP server** adds a scope description and an outlined footer Cancel. **Add AI member** has only **Add member** in the footer. Different field counts and textarea heights follow the data each form edits.

## Limits

The browser, speech, native opening and System Access displays used in-memory bridge responses. The checks compared rendered states and opened forms without submitting them. One synthetic member was inserted into the temporary fixture so the populated row could be measured. Theme and width comparisons are samples. The runs did not cover the Windows shell, screen-reader behavior, native permission dialogs, real importer behavior, or the full combination of errors, account states, focus states and long labels.
