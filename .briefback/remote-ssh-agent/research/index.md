# SSH keys and secrets of the desktop for a remote daemon

Snapshot 2026-12-28. Research only, nothing is implemented.

**Question.** A daemon on a remote machine runs `ssh prod`, `git push` or a signed `git commit`. The key is not on that machine: it is in Secretive, 1Password or a hardware key on the user's computer. Can the request reach the desktop, be approved there, and go back?

**Answer.** Yes for SSH keys. The remote machine gets a socket that speaks the ssh-agent protocol, and each request travels over the app's own channel to the desktop, which asks its local agent. The private key never moves, only a signature does. Passwords can be asked for the same way, but then the remote machine receives the secret itself.

## What the code has today

- Every SSH connection the desktop makes sets `ForwardAgent=no` (`apps/desktop/src/main/remote/ssh.ts`, `commonOptions`). Nothing is forwarded.
- The daemon finds an agent socket for its own git writes (`apps/daemon/src/git/writeEnv.ts`): `ssh -G` first, then the login shell. On a remote machine it finds that machine's agent, if any.
- An agent run and a terminal inherit the daemon's environment (`engine/acp/env.ts` `buildAgentEnv`, `terminals/shell.ts` `terminalEnvironment`), so `SSH_AUTH_SOCK` can be set for both in those places. The environment is fixed when the process starts, so the socket path has to outlive a reconnect of the desktop.
- `git/sshKey.ts` can create a key on the remote machine. It leaves security keys out because nobody can touch one there.
- A daemon-to-desktop request channel already exists for enrolled devices: `backend/worker/remoteBrowserControl.ts` on the daemon, `main/remote/browserControlCloud.ts` and `main/browser/remoteBrowserControllers.ts` on the desktop. It authenticates backend, machine, user, client and enrollment, reconnects, and ends with a trust change. It is strictly limited to browser messages, so this feature needs a sibling channel with its own operation, not new messages in that one.
- `browser/hostedExecution.ts` ties a turn to the desktop client that started it, which is what a request needs to pick a computer.

## What was run

`fixture/`: a Debian container as the remote machine (OpenSSH 9.2), another as the production host, and a Bun program on the Mac in place of the desktop. The program reads each agent message, reports it, waits, and passes it to a throwaway `ssh-agent`. The hop was plain TCP, not the app's channel. The files are a record and not a turnkey test: `run.sh` expects the image, the two containers (`relay-prod`, `relay-daemon`), a throwaway key and its agent to be there already, in the folder named at its top.

| Case | Observed |
| --- | --- |
| `ssh deploy@prod`, no key on the remote machine | logged in |
| Signed git commit | signed, and the desktop could tell it apart (`SSHSIG`, namespace `git`) |
| Approval takes 20 s | `ssh` waits, then logs in |
| Approval takes longer than the server's `LoginGraceTime` (10 s here, answered at 15 s) | the server drops the connection |
| Refusal on the desktop | `agent refused operation`, exit 255 at once |
| Desktop not reachable | `Permission denied (publickey)` at once, with no hint of the reason |
| `sudo -A` and an `ssh` password through an askpass program (`SSH_ASKPASS_REQUIRE=force`) | both worked, the prompt text says what is asked |
| Real Secretive socket (4.0.0) behind the relay | its two keys were listed; no signature was requested |

For a login the desktop can read, before it asks: the user name, the host key fingerprint, and whether the connection is forwarded. The host key was verified by its own signature over the session (`session-bind@openssh.com`), and a request forwarded from the production host arrived marked as forwarding. The host **name** is not in the request.

## What the sources add

"Source" was read on the page or in the code, "inferred" was not tested.

- **The key agent's own dialog cannot name the remote process.** Secretive and 1Password identify the local program on their socket, which will be the app (source: Secretive `SigningRequestTracer.swift`, https://www.1password.dev/ssh/agent/security/; the exact dialog text was not seen). The app needs its own dialog with device, chat, user and host.
- **1Password approval is per key and application, and lasts 8 hours by default** (source, same page). One approval would then likely cover every later remote request (inferred). The app has to keep its own rule for each request.
- **Secretive** sets the need for Touch ID per key when the key is made (source: `SecureEnclaveStore.swift`). A key without it signs with a notification only, so the app's dialog is then the only gate (inferred).
- **1Password's agent has Ed25519 and RSA keys only** (source: https://www.1password.dev/ssh/agent/).
- **A YubiKey is touched at the computer whose agent holds it**, so on the desktop (source for `ssh-agent.c`, the result is inferred). Apple's `ssh` has no FIDO support out of the box; Homebrew OpenSSH does (source: Yubico). FIDO keys may give no visible cue without an askpass on the Mac.
- **Passkeys from iCloud or 1Password do not work as SSH keys with a stock agent.** OpenSSH has WebAuthn signature formats, accepted by default since 10.3 (source: release notes), so a signer of our own is possible in theory only.
- **A host may be shown as verified only when** the server host key is inside the signed data (`publickey-hostbound-v00@openssh.com`) and equals the key bound to that session. Without it (servers older than OpenSSH 8.9, other SSH servers) a compromised remote machine can mislabel the destination (inferred from the protocol). The fixture prints both values and does not enforce this. The name comes from the desktop's `known_hosts`, looked up by the whole key.
- **The agent protocol shows where, never what.** The command run after the login, and the content of a signed commit, are not in the request.
- **OpenSSH advises against general agent forwarding** and names dialogs with no destination as easy to phish (source: https://www.openssh.org/agent-restrict.html).
- **1Password secrets:** the official SDK supports authorization through the desktop app, per account and process, with a 10 minute idle limit (source: https://www.1password.dev/sdks/desktop-app-integrations/).
- **Prior art:** guardian-agent (Stanford) approves a host and command; ShellWatch relays signing only, with a 60 s limit; VS Code Dev Containers forwards the local agent by itself; VS Code Remote SSH leaves it to `ForwardAgent`.
- **For unattended work** short-lived SSH certificates (Vault, step-ca, Teleport) fit better than a dialog nobody sees. They need changes on the production servers.

## Recommendation

1. **First: SSH keys.** The daemon owns an agent socket at a stable path for each chat and each terminal, so a request says which one it came from (a label, not a boundary: programs of the same account can open any of them). A request goes over a new channel of its own to the desktop that started the turn. The app shows device, chat, user, host and kind (login or git signature), then asks the local agent. Allow once by default, with an option for this host and chat for a limited time. Refuse unknown kinds and forwarded requests. Answer within about 60 s, and say so in the chat when no desktop is there. Off by default for each device.
2. **Then: passwords** through one askpass helper, typed or picked from 1Password by the user in the app. The remote machine receives the secret, so the dialog says so, and the prompt text is untrusted.
3. **Not now:** passkeys as SSH keys, certificates.

Open: whether a device connected only by SSH, with no enrollment, is in the first version; which desktop asks when the one that started the turn is offline; whether the phone may approve (it can approve, but it has no key).

## Not run

The app's real channel, a signature by Secretive, 1Password, a YubiKey or FIDO key, Windows, a server older than OpenSSH 8.9, several desktops at once.
