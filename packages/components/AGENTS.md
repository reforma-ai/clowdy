# @clowdy/components

Clowdy's design system: React components on React Aria Components, styled with `@clowdy/styles` tokens. Forked from Reforma; the fork is Clowdy's own (`NOTICE`), so unused parts are deleted, not kept for parity.

## Rules

- **Import by subpath only:** `import { Button } from '@clowdy/components/Button'`. Each folder under `src/` with an `index.ts` is a subpath (`./*` in `package.json`), the lowercase `hooks`, `modals` and `codeLanguages` too; `utils` has none and is internal. There is no root barrel: it would pull TipTap, Shiki and Lottie into the bundle.
- **Extend, do not parallel.** A pattern the app repeats becomes a prop or a component here; an existing component gets the option (`PanelEmptyState` got `label`) instead of a second component beside it.
- **CSS modules** wrap their rules in `@layer components` (app CSS stays unlayered, so it wins). Use tokens only: no raw colours, durations, z-index or shadows. Type through `@ruleset typography-*`, the focus ring through `@ruleset focus-ring`, screen-reader text through `@ruleset visually-hidden` (all need `@reference '@clowdy/styles/rulesets'`). Radii are squircles: `calc(var(--radius-X) * var(--squircle-radius-factor))` with `corner-shape: superellipse(var(--squircle-value))`.
- **Customise a component through its props or its documented `--clowdy-*` variables**, never by out-ranking `[data-size][data-variant]` selectors from outside.
- **Hidden focusable inputs and nested scrolling:** React Aria places its real checkbox, radio and switch input in an absolutely positioned visually hidden wrapper. Anchor the wrapper to the visible control (`position: relative` on the control root). Otherwise the input can be laid out outside an inner scrollport, and focusing it scrolls an outer ancestor far past its visible content, leaving a blank dialog without an error. `Scrollable`'s chrome wrapper uses `overflow: clip`, not `hidden`, so only the actual scrollport can scroll on focus. Check with real Chromium after scrolling a long nested list, since happy-dom has no layout.
- **Refs:** merge refs with `useMergedRef` (`hooks/useMergedRef.ts`), not `mergeRefs(...)` in render, so a callback ref keeps its identity.
- **Tests:** Vitest with happy-dom (`// @vitest-environment happy-dom`), `bun run test` here. Test what a caller sees (roles, names, focus, what a press does) through the public component.
- **UI text** that is one phrase has no final period (root `AGENTS.md`).

List row actions (rename, overflow menu) stay hidden until the row is hovered: put `data-show={listBoxItemDataShow.itemHover}` on the control.

## Catalog

Layout and text
- `Box` — flex `div`: `direction` (default column), `align`, `justify`, `gap`, `padding`/`paddingX`/`paddingY`, `wrap`, `fullWidth`, `fullHeight`, `grow`, `equalWidth`, `as`.
- `Text` — typographic span: `variant` (`xl`…`xs`, `heading-1`…`heading-6`, `label`, `code`), `color`, `weight`, `truncate`, `wrap`, `whitespace`, `select`, `as`.
- `Show`, `For` — conditional and list rendering helpers.
- `ContentColumn` — holds content at `--content-width`; put it inside the scroll container.
- `Separator` — divider: `orientation`, `spacing`.
- `Card` — plate on `Box`: `variant` filled|bordered|transparent, `color`, `size`, `hoverable`, `isActive`.
- `Resizable` — `ResizablePanelGroup`, `ResizablePanel`, `ResizableHandle`, `usePanelRef`.
- `SplitView` — a main column with a sidebar at its right on an edge to drag: the sidebar's toggle (`toggle`), its hover preview and its remembered width (`sidebarOpen`, `sidebarWidth`). On a phone it shows one column, `front`, and the toggle goes to the other. Changes and the file manager are drawn by it; a new view with a sidebar uses it in place of a group of its own.
- `Scrollable` — custom scroll chrome; headless `useScrollChrome`, `ScrollChromeRoot`, `ScrollChromeBars`, `elementScrollAxisSource` (see `src/Scrollable/README.md`).
- `Panel` — side panel: `Panel`, `PanelHeader` (`.Actions`, `.Button`), `PanelContent`, `PanelTab`, `PanelEmptyState` (`icon`, `title` or one-line `label`, `description`, `action`, `fill`), `PanelEmptyRow`, `PanelLoadingState` (`label`), `TreeChevron`, `FoldButton` (chevron toggle with `aria-expanded`).
- `TabStrip`, `Tab` — 40px scrolling tab row; `Tab` has `dirty` (a dot in the place of the close button) and `overlayClose` (the close button takes no room from a long label: it shows over the end of the label on hover or keyboard focus, and the label fades out under it, but only when it reaches the button; a short label keeps a place for the button after it and is not faded; the browser's tabs use it). `onContextMenu` with `menuOpen` gives it a right-click menu and keeps it highlighted while that is open. `AddTab` is the button that adds a tab, shaped as a tab (30px tall, as wide as its plus, or as its label after it with `showLabel`) with `active` for the tab that is not opened yet; the browser's [+] is one.
- `SettingsLayout` — the settings window and the only settings kit: `.Sidebar`, `.Content`, `.Pane`, `.Intro`, `.Empty`, `.Page`, `.Section`, `.Card`, `.Block`, `.Row` (labels and describes its control). Cards divide adjacent rows by default; use `divided={false}` only for content that needs its own separators.
- `Slot`, `AsChild`, `Pressable` — slot plumbing and React Aria's press wrapper.

Actions
- `Button` — `variant` filled|filling|ghost|bordered|transparent|inline, `color`, `size` xs|sm|md|lg|unset, `iconOnly`, `rounded`, `tooltip`, `tooltipDisabled` (keeps the tip shut without rebuilding the button), `disabledReason` (shown while disabled), `isPending` + `spinnerPlacement`, `href`.
- `SplitButton` — main action plus a menu of related ones (`menu`, `menuLabel`, `wrap`, `fullWidth`).
- `CopyButton` — copies `value`; `copyText`, `copyWithFeedback`, `useCopyFeedback`.
- `ToggleButtonGroup`, `ToggleButtonGroupItem` — segmented control.
- `List` row controls: `RowControls` (stops a row from taking its buttons' events), `RowActionButton` (`icon` + `label`).

Forms
- `Input` (`type` required; `prefix`/`suffix`, `hug`, `autoSelect`, `onSubmit`), `SearchInput`, `PasswordInput` (eye button that shows the password; `autoComplete` defaults to `current-password`).
- `CodeInput` — one-time code input (`numeric` or `alphanumeric`, optional `groupSize` dash separator), one box per character over a single real input: paste, `one-time-code` autofill and arrow keys work; `length`, `size` md|lg, `isReadOnly` while a code is checked. Ported from Reforma.
- `ControlGroup`, `ControlGroupInput` — inputs joined into one control (a width and a height, a color's channels): a row of `columns` or `templateColumns` with a 1px seam between filled fields, only its outer corners round, and the group's `size` and `variant` handed to the inputs. Ported from Reforma without its labelled fields and select.
- `ColorArea`, `ColorSlider`, `Swatch` (`Swatch`, `ColorSwatch`, `ImageSwatch`, `parseColorValue`), `ColorInput` — React Aria color controls ported from Reforma (`ColorArea` with sub-pixel pointer dragging, `ColorSlider` for hue/alpha/channels, `ColorSwatch` squircle chips, and `ColorInput` hex + optional alpha input).
- `Textarea` — `autoResize`, `isResizable`, `endAction`.
- `Select` — `items` + `children(item)`, `showSearch`, `isVirtualized`, `action` (a last row under a line that does something instead of being chosen, like Create organization…).
- `Checkbox` (`color="contrast"` for a neutral ticked box), `Radio`/`RadioGroup`, `Switch` (`disabledReason` shown while disabled).
- `FormField` — `.Label`, `.Description`, `.Error` wired to the control; `descriptionPlacement="bottom"` puts a hint on the chosen value under the control.
- `Autocomplete` — search field and list inside a popover. react-aria gives `Enter` of the field to the highlighted row as well, so an owner that handles it itself does so in `onKeyDownCapture` and stops it (`PickerList` in the app).
- `RichInput` — TipTap message box and composer doc helpers.
- `MarkdownEditor` — TipTap markdown file editor.

Lists, menus, overlays
- `List` — `Menu`, `MenuItem`, `MenuTrigger`, `MenuSection`, `MenuSeparator`, `MenuHeader`, `SubmenuTrigger`; `ListBox` family; `GridList` family; `useCellEditMode`, `useListHoverHighlight`, `listBoxItemDataShow`.
- `Popover`, `PopoverTrigger`, `PopoverScroll`; `useContextMenu` (right click, `openAt`), `useRowContextMenu` (rows of a list, ContextMenu key and Shift+F10), `installLongPressContextMenu`.
- `Tooltip`, `TooltipTrigger`, `TooltipContent`.
- `Modal` — `Modal.create(options)`: a dialog named by its title (`useModalTitleId`, `ariaLabel`), Tab held inside while it has a backdrop, `setDismissable(false)` while work runs. `Dialog` is the declarative form; `useModalContext`.
- `modals` — `openFormDialog` (the app's form-dialog defaults), `DialogLayout` (title, description, body, actions), `openConfirmModal` and `ConfirmModalContent` (`isConfirmDisabled`, not dismissible while pending), `ConfirmTextField` (type a name to confirm), `confirmDiscardChanges`, `Z_INDEX`.
- `Lightbox` — image preview. `Toast` — `toast.show/.success/.error/.info/.warning`, `toast.progress({title, total})` (persistent progress toast with `update(value)` and `close()`), `ToastRegion`.

Feedback and status
- `Chip` — the chip and pill: `tone` (none, neutral, primary, accent, success, warning, danger), `size` xs|sm, `shape` squircle|pill, `icon`, `tooltip`, `onPress` (a button).
- `Tag` — `TagGroup` and `Tag` for selectable or removable tags; `Badge` is a `Chip` with the tag colour names.
- `Alert` (+ `AlertIcon`, `AlertTitle`, `AlertDescription`, `AlertAction`) — in-page callout.
- `Marker` — inline status or labelled divider.
- `Spinner` (inline wait) and `Loader` (Lottie brand mark for a waiting page, with a line of text; uses `Lottie`).
- `ProgressBar`, `Meter` — 6px bar; `tone`, `--clowdy-progress-fill`.
- `Shimmer`, `ShimmerBlock` — sweeping text and blocks.
- `Hotkey` — key capsules; `hotkeysToSymbols`, `tooltipWithHotkey`, `tooltipWithSequence`.
- `Breadcrumb` — `.Link`, `.Page`.
- `Collapsible` — `CollapsibleTrigger`, `CollapsibleContent`, `CollapsibleMotionContent`, `useCollapsible`.
- `SortableList` — pointer drag and keyboard arrow reordering on the handle.
- `DiffStat` — `+N −M`. `PathText` — a path cut at its start.
- `Attachment` — `Attachments`, `Attachment`, `PreviewableAttachment`. `FileIcon` (+ `FileIconColorScheme`, which no one provides yet: icons use their dark variants). `FileDropOverlay`. `Image`.
- `CodeHighlighter` — Shiki block. `codeLanguages` — `codeLanguage`, `codeHighlighter` for CodeMirror.

Hooks (`@clowdy/components/hooks`): `useStickToBottom`, `useFileDrag`, `useFilePaste`, `useClickout`, `useDarkTheme`.

## Left out of the Reforma copy

Reforma's `chat` and `openui` folders and its Storybook stories were never copied. Its design-tool controls (angle, color, gradient, layout grid, unit inputs, CodeTextarea, Terminal, Avatar, HoverCard and others) were copied and later deleted unused; copy one again from Reforma if a feature needs it. `ControlGroup` came back that way, as its inputs only.
