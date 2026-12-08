# Desktop machine connection onboarding

## Product flow

Open the machine card's Settings dialog on the computer running Clowdy. Add a Connection section below Access.

- Connection status: Off, Available, or Unavailable.
- When available, display the verified host name or private network address and port, with copy actions.
- Pairing is initiated explicitly by the user on the computer hosting Clowdy. Show a short-lived pairing invitation with its expiry; do not display the daemon's existing bearer token.
- On the second computer, Add machine opens Direct first. Show the address and pairing fields with realistic examples. Explain that both computers need a trusted network, such as Tailscale.
- The hosting computer must be able to see and revoke its linked clients. Revocation must not remove tasks, worktrees, or other stored data.

The ordinary local installation stays offline-capable without exposing any incoming listener. A machine connected to a collaboration backend has its own identity and access rules. Do not equate backend membership with permission to control the desktop.

## Current implementation

The Add machine form supports the existing Linux SSH and configured direct-daemon workflows. Its direct connection expects a fixed address, port and existing full-access daemon credential; the desktop setup dialog does not configure this listener. A normal desktop installation therefore cannot be connected by entering its IP alone.

Do not show a generated address, placeholder credential, or enabled state as though it were a working configuration. Never copy the existing full-access local credential into renderer state. The Connection section can be introduced when a separately reviewed authenticated onboarding contract exists.

## Acceptance

Verify using two disposable desktop installations, with no real project or provider credentials. Check that the default state offers no incoming access, that pairing requires explicit consent, that unapproved clients cannot access data, and that revocation takes effect. Verify the actual UI on macOS and Windows. The current design does not implement or verify the live connection.
