# Device SSH key rotation

Feature task: CLO-1379

The device SSH key card shows the system identity found by `SshKeyService`, including existing OpenSSH keys. Users can confirm replacement of the displayed unencrypted identity on its existing path. The daemon validates the displayed identity before replacing it. The confirmation identifies the device and explains that the previous key must be removed from Git servers where it is registered.

## CLO-1380: Daemon and protocol

- [x] Add the owner-only rotation operation and protect against stale or repeated requests.
- [x] Verify replacement with temporary OpenSSH keys, including the on-disk public and private key pair.

## CLO-1381: Settings and review

- [x] Show the muted key path beside the heading, the server instructions underneath and actions on the right.
- [x] Copy the new public key after a confirmed rotation and make existing SSH sharing rules easier to identify.
- [x] Check older devices, existing setup flows, and wide and compact fixture renders.

## Verification

- Daemon SSH key suite passed with real OpenSSH keys in temporary homes. It covers copying the correct public half after replacement, duplicate confirmations, cancellation, linked files and a missing public sidecar.
- Workspace route and app transport tests passed. The rotate route is advertised independently and only available to device owners.
- Settings tests exercised cancellation, replacement and copying. The review also caught stale reads and duplicate responses from a closing shared-key approval dialog.
- Rendered Settings at 1280px and 390px, including the confirmation at 1280px. The title and path sit 4px apart and both action buttons have an 8px gap. The confirmation starts with Cancel focused.
