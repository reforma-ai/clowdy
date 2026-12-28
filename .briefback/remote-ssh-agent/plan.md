# SSH keys of this Mac on other devices

Research: `research/index.md`. Feature task: CLO-1079.

## Settled

- **What it is.** A remote device can ask this Mac to sign with its SSH keys. Private keys never leave the Mac. Passwords are not part of this plan.
- **Where it works first.** A Linux device enrolled in the Clowdy account, and the desktop app on macOS. The device, the backend that relays, and the app all need this version.
- **Any server, with a dialog.** The user can remember an answer: for this chat, or for this server. A remembered refusal is "never ask", which leaves the device's own key to be tried next.
- **The Mac decides.** Whether devices may ask, which keys they see, and the remembered answers are kept by the app's main process, never by the device. One switch for all of the user's own devices, off by default (decided on 2026-12-28, in place of a switch on each device: the question names the device anyway).
- **Where it is.** Settings > Security, which was System Access and keeps the macOS permissions (decided on 2026-12-28). The setting is of this Mac and covers every device, so it is neither under Remote devices nor under Device settings, whose picker would make it look like a setting of one device. Remote access, sessions, sites and app access stay beside their features.
- **Channel.** Its own operation (`ssh-agent-relay`), owner only and desktop only, next to the browser controller. Not a new message in that channel.
- **Stand-in agent.** The daemon gives each chat and terminal its own socket, so a request says where it came from. That is a label and not a boundary: programs of the same account can open any of them. Keys of an agent the device already has stay first.
- **What the dialog may claim.** A server is verified only when its host key is inside the signed data and matches the key bound to that session. OpenSSH before 8.9, GitLab.com and Bitbucket do not name themselves there, so they are asked about every time (checked on 2026-12-28; GitHub and Codeberg do). The name comes from this Mac's `known_hosts`; otherwise it is what the device says, and the dialog says so. An unverified login can be allowed once only.
- **Keys.** All keys are shared once it is switched on, until the user hides one.
- **A refusal** covers the login whichever key is tried next. Consent is for one key.
- **Members** of a shared device never reach the owner's keys: not from their chats and terminals, and not from their git writes.
- **Refused without asking.** Requests that arrive through agent forwarding from another server, and data that is neither a login nor an SSH signature.
- **Key sources.** Secretive, 1Password, the system agent, and key files in `~/.ssh` with a `.pub` beside them. A key file is loaded into a private agent of the app when it is first used.
- **Time.** An answer is awaited for 60 seconds, inside the default login limit of a server.

## Stages

- [x] **1. Relay channel** (CLO-1080): contract, backend relay mode, daemon end, desktop client. `575d0ba87` daemon and protocol, `71ca8a4b6` desktop client.
- [x] **2. Stand-in agent on the device** (CLO-1081): sockets, merge with a local agent, environment of agents, terminals and git writes. `575d0ba87`.
- [x] **3. Keys and approvals on the Mac** (CLO-1082): parser and verification, key sources, rules, Touch ID. `71ca8a4b6`.
- [x] **4. Interface** (CLO-1083): section in Settings > Security (first in Cloud & Devices), approval dialog. `94f61254d`.
- [x] **5. End to end check and review**. The real device code in a Linux container with real `ssh`, `sshd` and `git`, against the real Mac-side code; an independent security review, whose ten findings are fixed. `17c222754` and `93d8dba91`.

## Not in this plan

Passwords and 1Password secrets, approval from a phone, devices with no enrollment, macOS and Windows devices, the Windows desktop, passkeys as SSH keys.
