# Wide touch layouts

Feature task: CLO-1223

## Decisions

- Use two equal columns for chat on a short landscape phone. The transcript uses the left column and the existing composer and status blocks use the right column.
- Put tool navigation on the right, as on desktop, where a mobile window can fit it. Changes, Files, Docs, and Tasks use their existing split layouts when their content fits. Info can sit beside the chat.
- Use available width so the layout can adapt while folding and in split-window mode. Keep compact navigation on narrow screens and keep drafts in the existing chat instance.
- Verify the renderer at representative viewport sizes. Fold8 and Ultra ship with different aspect ratios, and iPhone Duo's usable width also varies by system bars and SDK.

## Current behavior

- The mobile shell uses a horizontal tab bar beneath full-width tools. Changes and Files use the shared SplitView, which forces one pane when the screen is compact. Tasks already measures its own width to distinguish the inline detail panel from a compact layout.
- Samsung publishes 2448 × 1848 and 2504 × 2256 physical pixels for the Fold8 and Fold8 Ultra inner displays. As a range for Android display scaling, cover both 3× and 2.625× viewports. Apple advises testing available bounds as the device folds and bars move.

[Samsung Fold8 comparison](https://www.samsung.com/uk/support/mobile-devices/what-is-the-difference-between-the-galaxy-z-fold8-ultra-and-z-fold8/)
[Apple iPhone Duo layout guidance](https://developer.apple.com/iphone-duo/prepare/)

## Stages

- [x] CLO-1226. Verify responsive transcript and composer columns, including when the keyboard takes space.
- [x] CLO-1224. Add right-side tool navigation and reuse each tool's wide layout. Exercise Changes, Files, Docs, Tasks and Info in their usual entry points.
- [x] CLO-1225. Inspect the fixture renderer at representative Fold8, Fold8 Ultra, iPhone Duo, and near-square foldable sizes. Check portrait, short landscape, resizing, and wide and narrow tool panes.

## Verification

The fixture renderer ran in Chromium with touch and mobile viewport emulation. Dimensions are CSS pixels and describe the tested app window. The matrix includes 816 × 616 and 933 × 704 for Fold8, 835 × 752 and 752 × 835 for Fold8 Ultra, 951 × 585 and 669 × 867 for iPhone Duo, and 791 × 820 for a near-square foldable. Changes fit both panes in all of those windows. At 669 × 867 its 618 px content area starts directly beside the rail and contains 378 px for the diff and 240 px for Source Control.

At 892 × 400 the transcript and composer each get 420.5 px beside the rail. The same draft survived rotation to 400 × 892 and the transcript kept usable height at 892 × 230. A portrait display at 669 × 330 kept the vertical composition when simulating the keyboard. Info opened beside the chat. Files and Docs kept their trees visible after opening a file, and an unsent subtask title survived both transitions between the drawer and the side-by-side detail pane.

The final fixture interaction pass reported no page errors. Visual inspection covered the landscape chat, short keyboard-height view, Info, Changes and the task detail. The relevant App suites passed 308 tests, SplitView and Drawer passed 25 tests, and the App typecheck and scoped Biome checks passed. The check used simulated viewport bounds and did not exercise a native fold hinge, OS keyboard, or system insets on a physical phone.
