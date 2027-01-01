---
name: Clowdy
description: Warm workshop chrome for the Clowdy app — terracotta, paper, squircles, dense type. Inherited from Reforma's design system.
colors:
  primary: "#d97348"
  primary-light: "#ed8c6a"
  primary-muted-light: "rgba(217, 115, 72, 0.08)"
  secondary-muted-light: "rgba(98, 64, 29, 0.05)"
  interactive: "#4f83f3"
  accent: "#6d6af8"
  success: "#5c9b6c"
  warning: "#d9a441"
  danger: "#d96c5f"
  surface: "#f8f7f5"
  background: "#f0ece8"
  secondary: "#e9e7df"
  secondary-content: "#242526"
  text: "#1b1c1d"
  contrast: "#1b1c1d"
  contrast-content: "#f8f7f5"
  surface-float: "#ffffff"
  white: "#ffffff"
  black: "#000000"
typography:
  display:
    fontFamily: "Onest, sans-serif"
    fontSize: "2.25rem"
    fontWeight: 500
    lineHeight: "2.5rem"
    letterSpacing: "0"
  headline:
    fontFamily: "Onest, sans-serif"
    fontSize: "1.5rem"
    fontWeight: 500
    lineHeight: "1.75rem"
    letterSpacing: "0"
  title:
    fontFamily: "Onest, sans-serif"
    fontSize: "1rem"
    fontWeight: 500
    lineHeight: "1.25rem"
    letterSpacing: "0"
  body:
    fontFamily: "Onest, sans-serif"
    fontSize: "0.8125rem"
    fontWeight: 400
    lineHeight: "1.125rem"
    letterSpacing: "0"
  label:
    fontFamily: "Onest, sans-serif"
    fontSize: "0.75rem"
    fontWeight: 400
    lineHeight: "1rem"
    letterSpacing: "0"
  button:
    fontFamily: "Onest, sans-serif"
    fontSize: "0.8125rem"
    fontWeight: 400
    lineHeight: "1.125rem"
    letterSpacing: "0"
  code:
    fontFamily: "Menlo, sans-serif"
    fontSize: "0.6875rem"
    fontWeight: 400
    lineHeight: "1rem"
    letterSpacing: "0"
rounded:
  xs: "0.25rem"
  sm: "0.375rem"
  md: "0.5rem"
  lg: "0.625rem"
  xl: "0.75rem"
  xxl: "1.5rem"
  2xl: "2.5rem"
  full: "624.9375rem"
spacing:
  xxs: "0.125rem"
  xs: "0.25rem"
  sm: "0.375rem"
  md: "0.5rem"
  lg: "0.75rem"
  xl: "1rem"
  xxl: "1.25rem"
components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.white}"
    typography: "{typography.button}"
    rounded: "{rounded.lg}"
    padding: "0.375rem 0.875rem"
    height: "2.25rem"
  button-primary-hover:
    backgroundColor: "{colors.primary-light}"
    textColor: "{colors.white}"
    typography: "{typography.button}"
    rounded: "{rounded.lg}"
    padding: "0.375rem 0.875rem"
    height: "2.25rem"
  button-secondary:
    backgroundColor: "{colors.secondary}"
    textColor: "{colors.secondary-content}"
    typography: "{typography.button}"
    rounded: "{rounded.lg}"
    padding: "0.375rem 0.875rem"
    height: "2.25rem"
  button-contrast:
    backgroundColor: "{colors.contrast}"
    textColor: "{colors.contrast-content}"
    typography: "{typography.button}"
    rounded: "{rounded.lg}"
    padding: "0.375rem 0.875rem"
    height: "2.25rem"
  button-ghost:
    backgroundColor: "{colors.primary-muted-light}"
    textColor: "{colors.primary}"
    typography: "{typography.button}"
    rounded: "{rounded.lg}"
    padding: "0.375rem 0.875rem"
    height: "2.25rem"
  input:
    backgroundColor: "{colors.secondary}"
    textColor: "{colors.secondary-content}"
    typography: "{typography.body}"
    rounded: "{rounded.lg}"
    padding: "0.375rem 0.625rem"
    height: "2.25rem"
  card-filled:
    backgroundColor: "{colors.secondary-muted-light}"
    rounded: "{rounded.lg}"
  card-bordered:
    backgroundColor: "transparent"
    rounded: "{rounded.lg}"
---

# Design System: Clowdy

> Inherited from Reforma's design system. The tokens, type, shape, and component rules below are Clowdy's starting point; sections about Reforma's own product (variable galleries, published sites) describe the source product and will be rewritten as Clowdy's screens appear.

## Overview

**Creative North Star: "The Warm Workshop"**

This file is the Clowdy product chrome (`apps/desktop`, `@clowdy/components`, `@clowdy/styles`). Projects people open in Clowdy bring their own tokens: do not pour terracotta and Onest into them.

The chrome is a quiet tool. Dense, warm, no decoration. Brand lives in Terracotta and squircles, not in illustration, atmosphere, or marketing layout. You are drawing a workbench: paper surfaces, clay for the one voice, faint lift only when something actually floats.

Consume the `@clowdy/styles` CSS variables. Do not invent a parallel palette, type scale, or radius. Tokens live in `packages/styles/src/tokens/` and are edited there by hand (there is no Figma sync).

**Key Characteristics:**

- Warm paper plates, Terracotta as the single voice, Tool Blue and Workshop Violet as supporting semantics
- Onest for all UI type; Menlo only for code
- Compact: default body is 13px (`--text-md`)
- Squircles (`superellipse(1.75)`) on controls, cards, inputs, modals — pills opt out
- Tonal stacking; shadows only on floats
- Light and dark via `.dark` remaps of the same semantic tokens

Confirmed rejections: generic AI-saas (purple gradients, Inter, glassmorphism); Figma/Linear chrome clones; playful or illustration-led product UI.

## Colors

Warm paper and clay. Accents are semantic, not a rainbow.

### Primary

- **Terracotta** (`{colors.primary}`, `--color-primary`): the one voice. Filled primary buttons, input focus border, active card stroke, focus rings (`--color-primary-muted-border`). Hover fill steps to `{colors.primary-light}`.

### Secondary

- **Tool Blue** (`{colors.interactive}`, `--color-interactive`): links, selection, and interactive semantics — not the brand fill.
- **Workshop Violet** (`{colors.accent}`, `--color-accent`): a real token. Use it as a semantic color, never as a gradient wash.

### Tertiary

- **Success / Warning / Danger** (`{colors.success}` / `{colors.warning}` / `{colors.danger}`): status only. Danger fill for destructive confirms. Do not restyle the whole chrome in these.

### Neutral

- **Warm Paper** (`{colors.surface}`, `--color-surface`): default plate. Light-50 clay-tinted off-white.
- **Warm Stone** (`{colors.background}` page, `{colors.secondary}` control fill, `{colors.secondary-content}` on those fills): the stacked workshop sheets.
- **Ink** (`{colors.text}`): default copy. **Contrast** (`{colors.contrast}`) is the loud neutral fill (near-black in light); content on it is `{colors.contrast-content}`.
- **Float** (`{colors.surface-float}`): modal/popover sheets. Overlay is `--color-black-a60`.

Dark mode (`.dark`) remaps the same names: surface goes to `--color-secondary-900` (floats to `--color-secondary-950`), text to Warm Paper, contrast to a light stone fill. Do not author a second palette.

The composer uses `--color-chat-composer`, an alias of `--color-surface-float` in both themes. The user bubble uses `--color-chat-message` (Terracotta at low alpha in light).

**The Terracotta Rule.** Terracotta is the voice, not the wallpaper. One filled primary (or one focus ring) per region. If a screen is orange, you used it as paint.

**The Token File Rule.** New chrome color is a semantic (`--color-primary`, `--color-secondary-muted-light`, …) or a local alias to one. Raw hex in a feature CSS module is a bug unless it is a one-off overlay you cannot name.

## Typography

**Display Font:** Onest (sans-serif fallback)
**Body Font:** Onest (sans-serif fallback)
**Label/Mono Font:** Onest for labels; Menlo for code (`--typography-text-code-sm` / `code-xs`)

**Character:** One family, tight and even. No display serif, no Inter, no letter-spacing theater. Size does the hierarchy; weight only parts headings (500) from body (400). Buttons are 400 up to `md` and 500 at `lg`.

### Hierarchy

- **Display** (`heading-1`, `{typography.display}`): rare chrome titles. 36px / 40px, medium.
- **Headline** (`heading-2`, `{typography.headline}`): 24px / 28px, medium. Page-level in settings/empty states.
- **Title** (`heading-3`–`heading-6`, `{typography.title}` at lg): 18px down to 12px, medium. Section labels in panels.
- **Body** (`text-md`, `{typography.body}`): default UI copy. 13px / 18px. `text-sm` (12px) and `text-xs` (11px) are the two steps down; `text-lg` (16px) and `text-xl` (18px) are the two steps up — not a second body.
- **Label** (`label-sm`, `{typography.label}`): 12px / 16px. Field labels, helper text.
- **Button** (`{typography.button}`): 13px regular on `md`. Size `sm`/`xs` drop to 12px; `lg` is 16px medium.
- **Code** (`{typography.code}`): Menlo, 11px default.

Use `<Text variant="…">` from `@clowdy/components`. Do not invent a type ramp in a feature file.

**The Density Rule.** Chrome body is 13px. Do not “fix” it to 16px for readability. This is an editor, not a marketing page.

## Layout

Mobile-first custom media in `@clowdy/styles`: `--tablet` 640px, `--desktop-sm` 1024px, `--desktop` 1280px, `--desktop-md` 1440px, then `--fhd` / `--qhd` / `--uhd`. Named max counterparts exist (`--tablet-max`, …).

Spacing is a 2px-based rem scale. Prefer the named steps `{spacing.xxs}`–`{spacing.xxl}` (`--spacing-xxs` … `--spacing-xxl`) and Box `gap` / `padding` (`xxs` | `xs` | `sm` | `md` | `lg` | `xl`). Numeric `--spacing-2` … `--spacing-288` exist; do not skip the named steps for ordinary chrome.

Density is compact: `md` controls are 36px tall (`--spacing-36`); `sm` 30px; `xs` 24px; `lg` 56px. Panel and chat UI live at `sm`/`md`. Do not stretch editor chrome to marketing padding.

No page max-width or marketing grid in the product shell. Workspace and editor are full-viewport tools. Settings live in a modal chrome (`SettingsLayout`), not a marketing column.

### Phone

A phone is `COMPACT_SCREEN_QUERY` in `@clowdy/lib/compactScreen`: a screen under 768px, or a short touch one. A desktop window under 768px is one too, and goes down to 550px (`windowOptions`), with the type and the controls at their desktop size. From there to 960px the wide shell has the chat list over the chat. `AppShell` gives it `MobileShell`, which is made of the same screens as the wide shell.

- Three views slide: the chat list over the left part, the chat, the tools over the whole screen. The app opens on the chat. Buttons at the top of the chat open the sides, and so does a swipe with two fingers. One finger opens the list with a swipe to the right from the left half of the chat or opens the tools with a swipe to the left from the right half. Swiping left over the chat beside the list closes it. One finger can still switch the space over the list or scroll wide content. To reply on a phone, use the message's Reply action.
- The Spaces stand in a row over the chat list, whatever Settings say (`SpaceSwitcher`): an icon for each with the dots of what goes on in it, so all of them are in sight at once. A press opens a Space and a swipe over the list goes to the next one. The row stays put while the lists slide, and scrolls when there are more than fit. Under it are the name of the open Space and its menu. The archive, the hidden folders, search and Settings are at the bottom, in a thumb's reach. An app update, while there is one, comes first in that row.
- In a narrow desktop window the window buttons stand in the chat's first row, which starts after them on macOS and ends before them on Windows. The tools, and on macOS the chat list, leave them an empty strip on top. Drawers and toasts start under them. The empty part of that height moves the window.
- The tools are those of a wide window without Ask, which needs a place beside the chat. They stand in a bar at the bottom with Chat first, and the bar scrolls where they do not all fit. A horizontal swipe moves through the available tabs in the bar's order. Swiping right on the first tab brings the chat back. Files can be edited, and a file with unsaved edits has a Save button in the row of its tab where the keyboard is drawn. Ask `ui.hasPanelTab(tab)` before offering a tool, so nothing leads to one that is not there.
- A wider touch window puts those tabs in a rail on the right. The chat header keeps the regular content inset on that side. The rail has words under its icons as on a desktop, unless Settings turn them off or the screen is a phone's by `COMPACT_SCREEN_QUERY`. Info can sit beside the chat, with an edge between them to drag, and its width is the one the desktop layout keeps. A swipe to the right from the left half brings the list over the chat and over Info beside it. Changes, Files, Docs and Tasks use the width of their own view to decide whether their two panes can fit, and leave horizontal gestures to their content.
- The mobile rail and sliding views share one horizontal safe area. Layout breakpoints and swipe targets use the space inside it, including on a display with a system bar on one side.
- A short landscape phone lays out the transcript and composer in equal columns below the conversation header if both columns fit. Status blocks and the composer live in the right column. Opening the keyboard on a portrait display keeps its chat layout.
- The handle of a drawer stands over the window, on the dimmed page, so the window keeps its own edges: the close button is 8px from the top and from the side. A pull or a tap on the handle closes the drawer. In Settings the search field shares the row of the close button, and so does the title of a page, with Back before it as an arrow without a word. That row is 16px from the top, and the content starts 16px under it.
- The image preview is a full-height drawer: the title beside the close button, the image in the middle, then the description and the thumbnails (beside the image on a phone on its side). A zoomed or very tall image scrolls under the title, and a pull down anywhere over a fitted image closes the drawer.
- An open task is a drawer over the tools. Where the panel of a wide window is under 720px, the task takes all of it, with no strip of the board beside it.
- Back (the gesture of the phone, the button of the browser) goes one step out inside the app: it closes the menu, the dialog, the page of Settings, the file or the list that is on top, then goes to the place before, and leaves the app when there is none. The shared `Modal`, `Popover` and `SettingsLayout` take part by themselves. A view with a step of its own adds it with `useBackSteps` or `useBackLayer` (`@clowdy/lib/backLayers`), and a place belongs to `NavHistory`. Closing something by its cross is the same step back, so Back never opens it again.
- A feature does not ask for the screen size. What differs lives in the shell and the layout components: `ScreenLayout`, `SplitView` (one column at a time), `Modal` (a bottom drawer, unless `compact: 'window'`) and `SettingsLayout` (the list, then the page with Back).
- The root size is 125% on a phone, so everything in `rem` is larger: text, spacing, controls and icons. Code that lays out by numbers takes them through `remPixels` (`@clowdy/lib/css-units`). Auth pages (`.auth-page`) stay at 100% root size and step their `lg` controls down from 56px to 48px on a phone so they do not double-scale.
- The sides of the chat are narrower than on a desktop (`--page-inline-inset`), so its words start under the button of the list.
- A press on a folder in the chat list opens its page, where New chat is, so its row has no button for one. The chevron after the name folds it.
- The title of the chat has its pull request or its commits at the end of the line, before the button of the tools, since the list that says it is out of sight. `ChatCheckoutBadge` does this.
- After them are the limits of the provider picked in the message box, the mark and the percent (`ChatUsageStatus`), since a phone has no title band. A press shows the limits of that provider alone. The page of a new chat has the badge in the same place, and it follows the model picker.
- A toast sits near the top of the screen on a phone (`base.css`), spanning up to the page inset so longer messages stay compact. More words wrap downward, and a swipe up or to the right takes it away. On a desktop toasts are at the bottom right. The look and token measures are one and belong to `Toast`: a tile at the start with the type's icon or the spinner, buttons as high as the tile, and both leading and trailing controls vertically centered against the text, growing with the 125% phone root size.
- The web page does not zoom under two fingers (`apps/web/src/index.html` and `base.css`): they slide the views.
- The web app installs to the home screen without the browser's address bar (`apps/web/src/public/app.webmanifest`). The phone's status bar and the strip with the gesture handle have the color of the page behind the views, `--color-surface`, and follow the theme (`theme.ts` keeps `theme-color` at it). Chrome on Android does not draw an installed app under that strip yet, so a view that reaches the edge of the screen has this color there.
- Fields have 16px text in Safari on iOS, below which it zooms into them. Other browsers keep the size of the text around them.
- An action shown on hover is always shown on `(hover: none)`, or has another way there. A chevron that takes the place of an icon stands beside it. Hover cards ignore a finger and open for `:focus-visible` only.
- In Settings a select, a field and a segmented control are always under their text, as wide as the row, and a switch is always at its end. `SettingsLayout.Row` and `Section` do this. The title of a page is `heading-3` there, one step down from the desktop, and the line under it is as large as the text of the rows.
- A popover that opens at the side of its trigger, a submenu for one, opens under it on a narrow screen. `Popover` does this.
- Text selected with a finger has the system's own menu over it, which a page can neither move nor hide. Our buttons for a selection stand at the top of the chat instead. With a mouse they are at the words and follow the scroll. `SelectionReply` does this.

What depends on the keyboard asks `usesScreenKeyboard()` (`@clowdy/lib/screenKeyboard`), not the screen size or the touch: a tablet has the wide layout and a drawn keyboard, and may have a real one connected. With a drawn keyboard an opened chat, list or terminal takes no focus, Enter is a new line, a message to a busy agent waits in the queue unless Settings say otherwise, and neither a shortcut nor the Shortcuts page is shown (`html[data-screen-keyboard]`).

## Elevation & Depth

Tonal first. Surfaces stack by color (paper → stone fill → muted → float). Shadows exist as tokens and are for things that leave the plane.

Buttons, cards, inputs, and rails are flat at rest. Depth is a darker or lighter plate, a 1px muted border, or a press scale — not a drop shadow.

### Shadow Vocabulary

- **xs–xl** (`--shadow-xs` … `--shadow-xl`): increasing offset and blur, all `black-a5` except xl at `black-a8`. **xl** is the modal lift (`--modal-box-shadow: var(--shadow-xl)`).
- **Float** (`--shadow-float`, remapped in dark): the lift of a small float — popovers, menus, a button over a selection — with a 1px `--color-surface-border`.
- **AI glow** (`--effect-ai`): 20px Terracotta-alpha bloom. For AI-authored moments, not for every button.
- Dark modal: a 1px light hairline (white at 12%) plus a `0 16px 40px` `black-a50` shadow — not the light-mode xl recipe.

**The Float-Only Shadow Rule.** If it does not overlay the page (modal, popover, tooltip, menu), it does not get a shadow. No ambient card shadows. No glass.

## Shapes

Squircles are the default control silhouette. `--radius-lg` (10px) on `md` buttons, inputs, and cards; `--radius-xl` (12px) on modals. Always multiply radius by `--squircle-radius-factor` and set `corner-shape: superellipse(var(--squircle-value))`. The factor lives on `:root` (1, or 1.573 where superellipse is supported) — do not wrap call sites in `@supports`.

Pills (`rounded` on Button, `--radius-full`) force `corner-shape: round`. Do not squircle a pill.

Borders are 1px. Default inputs have a transparent border that becomes Terracotta on focus and muted stone on hover. Cards: filled (no stroke), bordered (muted stroke), or transparent.

**The Squircle Rule.** New controls inherit the squircle. Do not switch a one-off to `border-radius: 8px` “to match iOS” or to sharp rects “to look more editor.” Pills and true circles are the only opt-out.

## Components

Primitives live in `@clowdy/components`. Variant APIs are data attributes, not new CSS files.

### Buttons

Refined and restrained. Fill is the one action; ghost and filling do the rest.

- **Shape:** squircle; radius tracks size (`sm` 8px, `md` 10px, `lg` 12px). Icon-only buttons scale to `0.92` while pressed; text buttons do not scale. 150ms ease-out. Focus: 4px Terracotta-muted ring, no offset (`@ruleset focus-ring`, `--color-focus-ring`), the one ring of the app.
- **Primary filled:** Terracotta plate, white label. Hover: `{colors.primary-light}`.
- **Secondary filled (default):** Warm Stone plate. Default when `color` is omitted (except `inline` / `transparent`, which inherit).
- **Contrast filled:** Ink plate, paper label. Used for the commit button and other prominent neutral actions.
- **Ghost:** muted tint of the color, no border. Quiet paired actions.
- **Filling:** transparent until hover paints a muted plate.
- **In Settings, the look says where a press leads.** A button that opens a page in the browser is `filling` with an icon before its label: the site's logo (GitHub) or the up-right arrow. Use `LinkButton` (`packages/app/src/shared/LinkButton.tsx`), which draws it. A button that does something inside the app always has a visible shape, `filled` by default (`bordered` and `ghost` where a row has a stronger action), never a text-only `filling`. Two exceptions: icon-only buttons stay `filling`, and a removal at the start of a dialog's bottom row is a red `filling` that fills red when it asks to confirm. In a sign-in window the button that opens the page is the step to take, so it is contrast filled with the arrow until it is pressed; then Done is.
- **Bordered / transparent / inline:** stroke, fade, or in-copy link. Inline has no padding and inherits type.
- **Disabled:** `--opacity-disabled` (0.4). Pending: in-button spinner, label hidden.

### Chips

Chat chips: 20px tall, `sm` squircle, muted stone fill, 11px type (`text-xs`); a status pill is the same chip fully round. Interactive hover darkens the plate. Focus uses the same Terracotta-muted ring as buttons. Build them with `Chip` from `@clowdy/components/Chip`, which holds the one tone map.

### Cards / Containers

- **Corner Style:** squircle, `md`/`lg`/`xl` by size
- **Background:** filled = `--color-secondary-muted-light` (or the color’s muted-light); bordered = transparent; transparent = no plate until hover
- **Shadow Strategy:** none. Press on hoverable cards: `translate 0 2px` + `scale(0.98)`
- **Border:** 1px; active/selected uses Terracotta
- **Internal Padding:** caller-owned (Box), not baked into Card

#### Head and rows

Two layouts cover a small card with a head. Start from the one that fits instead of adding up paddings by eye.

- **Card with pressable rows** (Shortcuts of a new browser tab, `BrowserServers.module.css`): 4px of card padding around the plates of the rows, 8px of inline padding in the head and in each row, a head 40px high with its text and button centred, `sm` (30px) icon buttons in the head. Each further section repeats the 40px head under a 1px line.
- **Card to read** (Space card, work progress; `ProjectCard.module.css`, `WorkProgressPill.module.css`): 12px on every side, 1px line under the head with 12px above and below it, rows 6–8px apart. One line, under the head; the rows after it are not divided.

In both:

- **The text or the control sets the height, not both.** A button or key capsule taller than the heading gets a negative margin or a fixed head height, so it does not push the heading down.
- **A corner control has equal room at the top and at the right**, measured to its hover plate, not to its glyph.
- **One left line** for the heading, the icons of the rows and the text of a note; **one left line** for the texts after the icons, also when a row has a dot in place of an icon.
- **Icons on every row of a settings card, or on none.** Keep the rule per card: give every row in a card an icon or leave the whole card without them, because one row with an icon among rows without moves its text off their line. The head of a card, as of a provider with its hosts under it, is not a row.
- **One centre line** for every control at the right end, whatever its size: a 24px and a 30px button share the middle, so the larger one has 3px less inset.
- **The room that shows is what counts.** The line box adds about 4px above the capitals and nested paddings add up: compare the distance from the card's edge to the letters with the distance to the left edge and to the first row.

### Chat widgets

An agent's widget in an answer (`clowdy-ui` fence) is drawn by OpenDIL in an isolated frame. `packages/app/src/stream/markdown/widgetFrame.css` gives it the look of the components here, with the token values `WidgetBlock` sends.

- **Neutral by default.** Primary buttons, checked controls and the first series of a chart are Contrast, the second is a neutral gray. Hues come from the third series on, in an order that color-blind readers can tell apart. Terracotta is only the focus.
- **No frame by default.** A widget stands in the answer like a Markdown table. The agent adds a bordered card when several parts read better as one unit. A table inside a card drops its own frame and takes the card's edges.

### Inputs / Fields

- **Style:** filled Warm Stone, squircle, 36px at `md`, body type. Prefix/suffix sit inside the plate.
- **Focus:** 1px Terracotta border (`:focus-within`). No extra glow.
- **Hover:** muted stone border, not a fill change.
- **Error:** danger border; focus becomes `--color-danger`.
- **Disabled:** 0.4 opacity. Bordered and transparent variants exist; default is filled.

### Navigation

Workspace and editor chrome are toolbars and rails, not a marketing nav. Items are Buttons (`filling` / `transparent` / `icon`) and Text. Active is tonal or Terracotta text, not a pill nav copied from Linear. Settings use `SettingsLayout`: sidebar list, title, panes inside modal chrome.

### Modal (signature)

Float plate: `{colors.surface-float}`, 1px muted border, `--shadow-xl`, `--radius-xl` squircle. Overlay `--color-modal-overlay`. Title row 40px. This is the only place large radius + shadow stack by default.

## Do's and Don'ts

### Do:

- **Do** consume `@clowdy/styles` and `@clowdy/components`. Map local CSS variables to those tokens.
- **Do** keep Terracotta rare: one filled primary or one focus per region.
- **Do** set squircles on new controls (`corner-shape` + `--squircle-radius-factor`).
- **Do** use Onest at `--text-md` (13px) for chrome body; Menlo only for code.
- **Do** stack plates tonally (paper / stone / muted / float) before reaching for a shadow.

### Don't:

- **Don't** pour this system into the projects people open in Clowdy.
- **Don't** use Inter, purple gradients, or glassmorphism.
- **Don't** clone Figma or Linear chrome.
- **Don't** illustrate the product shell or make it playful.
- **Don't** put drop shadows on cards, buttons, or rails.
- **Don't** put tooltips over text that is already visible in full. Gate truncation or responsive-collapse tooltips on actual overflow or hidden state.
- **Don't** invent a 16px body “for a11y” in the editor chrome.
