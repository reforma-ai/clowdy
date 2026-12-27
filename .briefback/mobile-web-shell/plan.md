# Mobile web shell

> Keep this plan current during implementation. Check a stage only after its done-when, review and commit.

**Goal:** Clowdy opened from a phone is usable: chats, the chat, Info, Changes, Tasks, Files, Docs, Settings and every dialog.
**Approach:** One switch at the top of the app picks the desktop `Shell` or a `MobileShell` made of the same screens. What differs
by screen size lives in the shell and in shared layout primitives (split view, Modal, SettingsLayout), never in a feature component.
**Feature task:** CLO-1041
**Audit:** `.briefback/mobile-web-shell/research/audit.md`

## Settled with the user

- A separate mobile shell from the same components. Move code into shared components rather than duplicate logic; a refactor is welcome.
- Three views side by side: chats (left), chat (center), tools (right). Buttons open the left and right ones and come back; a two-finger
  sideways swipe slides between them. The app opens on the chat.
- Tools on the phone: Info, Changes, Tasks, Files and Docs (view only). No Ask, Terminal or Browser: their entry points are hidden, not dead.
- Info never opens by itself.
- Settings keeps every page and option. Full screen: the list of pages, then the page with Back.
- Every dialog becomes a bottom drawer, with an option to opt a dialog out. Menus and popovers stay as they are.

## Decided while planning

- Mobile means `(max-width: 767px), (pointer: coarse) and (max-height: 500px)`, the second part for a phone on its side. The desktop
  window is at least 960 px wide, so it never matches. One helper owns the query: `packages/lib/src/compactScreen.ts`.
- One-finger swipes keep what they do now: reply on a message, change the space on the chat list, scroll code sideways.
- The tools view is the side panel's own state (`sidePanelOpen`, `sidePanelTab`), so links into Changes or Files slide to it.
- `UiStore.hasPanelTab(tab)` says which tools exist; it replaces the check for the built-in browser alone.

## Contract

```ts
// @clowdy/lib/compactScreen
export const COMPACT_SCREEN_QUERY: string;
export function isCompactScreen(): boolean;      // for code outside React; false without matchMedia
export function useCompactScreen(): boolean;
```

`ui.settingsPageShown` and `ui.setSettingsPageShown(shown)`: on a phone, whether Settings is on a page (true) or on its list.

`ModalOptions.compact?: 'drawer' | 'window'`, `'drawer'` by default.

## Stages

- [x] **1. Shell** (CLO-1042; `fcbc2ad3a` helper and window state, `fbb4101d6` shell): compact screen helper, window state, `MobileShell` with three views, gesture, tools view, hidden tools, web page
  head (safe areas, keyboard, no zoom on focus), hover-only actions on touch.
  Owns `packages/lib`, `packages/app/src/{App.tsx,base.css,shell,shared,gestures,stores}`, `packages/app/src/features/{sidePanel,agents,chats,sideChats,terminal,openWith,browser}`, `apps/web`, `packages/i18n`.
- [x] **2. Dialogs and Settings** (CLO-1043; `360b1df29`): bottom drawer in Modal, Settings as list then page.
  Owns `packages/components/src/{Modal,modals,SettingsLayout}`, `packages/app/src/features/{settings,quickSearch}`. Needs the helper from 1.
- [x] **3. Split views** (CLO-1044; `03aea86da`): one shared split view for Changes and the file manager; one column on a phone; files view only.
  Owns `packages/components/src/Resizable`, `packages/file-manager`, `packages/app/src/features/{changes,files}`. Needs the helper from 1.
- [x] **4. Integration** (CLO-1045; `8695d8ab2` docs, `c9cd53210` fixes of the review): review, checks at phone and desktop sizes, `DESIGN.md`, `CHANGELOG.md`, README, delivery. Needs 1 to 3.

## Checks

- Unit tests for the helper, window state, gesture, Modal option, SettingsLayout and split view; existing suites of the changed packages.
- Screenshots at 390 x 844 of every view, tool, settings page and a sample of dialogs; at 1440 x 900 the desktop looks as before.
- Not covered without the user: a real iPhone (keyboard, safe areas, edge swipe) and a signed-in Cloud account.
