# Providers: guided sign-in, no Cursor, Grok 2.0

Task: CLO-1230. Stages: CLO-1231 (window), CLO-1232 (Grok), CLO-1233 (Cursor).

Asked by the user on 2026-12-31. They are the only user of Clowdy, so nothing here needs a migration or support for older clients.

## Settled

- Signing in to a provider happens in a window with numbered steps, never in an inline row beside a spinner. Every kind of login uses the same window.
- The composer's Sign in button opens that window in place. It no longer opens Settings.
- Clicking the window's button is what opens the browser. A login that finishes by itself says so and has no Done button that does nothing. A pasted code is sent with Done.
- GitHub and GitLab sign-ins share the old row, so they move to the window too.
- Cursor (the agent) is removed: list, integration, settings, icons, docs. The Cursor editor in Open with stays. A clean delete: no legacy label, no offer to switch, no migration, no compatibility code. Old Cursor chats fall into the existing state for an agent Clowdy no longer has.
- Grok Build is 2.x only. 1.x is not supported.

## Grok 2.0.31, checked signed out in a throwaway home

- Installer: `https://x.ai/cli/unified/install.sh` (bash) and `install.ps1`. `install.sh` without `unified` and npm still ship 1.x.
- `grok agent stdio` and `grok acp` both answer ACP v1 with the same capabilities. `grok update --check --json` is unchanged.
- `grok login --device-auth` prints one cursor.com link, no code, and finishes by itself.
- `grok whoami --format json` says who is signed in. `grok usage --json` has a documented shape on this build.
- Not checked: anything signed in (a run, the account, the usage, text recipes). Needs the user's login.

## Stages

- [x] Sign-in window: app, `apps/daemon/src/providers/login.ts`. `551e5aa0d`, review fixes in the commit that ticks this line
- [x] Grok 2.0: `apps/daemon/src/providers/grok/`. `bc0aba526`. Signed-in behavior still to check
- [x] Remove Cursor. Merged in `f70f816f5`
- [x] Integrate, visual check, review. An independent review found six defects in the window, all fixed. Cursor and the order were clean

## Left open

- A real login was not run to its end for any provider: only fixtures and a signed-out Grok.
- On Windows the login programs still open the browser themselves, so Open can lead to a second tab.
