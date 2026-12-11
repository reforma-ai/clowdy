# Machine selection in the chat UI

## Screen layout

Keep the existing new-chat composer and its model, mode and workspace controls. The machine is one additional compact picker, not a separate configuration step.

```text
[ This Mac ▾ ]   [ New worktree ▾ ]   [ Model ▾ ]
```

The machine picker is a single menu with familiar rows and sections:

```text
Personal
  ✓ This Mac
    Home Linux

Reforma
    Development server
    Mac mini                     Offline
```

Each row uses the shared menu item component, with the machine name as its main label. An offline machine is disabled with a short status, not a second paragraph. Do not show private machines the member cannot access.

The workspace selector remains unchanged visually. Git identity belongs to Changes and repository setup, not a permanent row of controls in every composer. If the current selection is not eligible, show one concise reason next to that control.

## History

The chat header shows the machine name when available; historical chats remain readable when a machine is unavailable. No additional full-width warning banners. A read-only view has one short indication and does not render action buttons that cannot be used.

## Review boundary

This is a UI specification only. The current shared history surface does not support interactive execution. Keep unavailable controls disabled or absent until their supported and authorized product behavior is independently reviewed. No general-purpose remote command relay or new access mechanism is part of this design.

The design should be tested with synthetic personal and team machine lists, unavailable machines and same-named machines from separate backends. Real product UI wiring and visual acceptance are still open.

## Desktop integration (CLO-653)

The ordinary new-chat composer now includes the machine menu. Its selected row is the window's active daemon: this computer for solo use, or the active SSH environment's name. Workspace, model and Send continue using that daemon's existing chat contract.

The menu reads the existing authorized backend directory, groups personal and team machines under each backend, and disables other destinations with Offline or Start from a shared Space. Failed directory reads hide stale machine rows and show a refresh failure. Backend connection IDs qualify menu keys, including when machine and team names coincide.

The missing execution contract is specific: `chat.create` accepts project, folder and workspace choices on the connected daemon, but has no backend/machine destination. The directory does not map a machine to an authorized chat transport or a portable workspace. Selecting a directory machine therefore cannot safely route creation yet. No selection is persisted and no remote command relay is introduced. Real remote destination selection remains open until that contract exists.

Final external and packaged acceptance remains with the user. This slice does not change GitHub identity controls or shared history execution.

## Shared Space chats (CLO-685)

A shared Space's chat screen has New chat: the machine menu lists only the machines of that Space's backend account, grouped personal and team, and disables a machine that is offline, lacks the worker's `chat.create`, or (owner view) is not added to the Space, with that reason. Start chat calls the backend's own `POST /v1/spaces/:space/chats` with the machine, folder, workspace (folder or new worktree for a Git folder) and the team Git identity for every Git folder; the backend checks the member, the machine and its Space grant. A refusal stays on the form; a retry of the same message reuses its command ID; nothing falls back to this computer. The created chat keeps its backend, Space and machine; a follow-up message uses the backend's message route and is offered only while the chat's machine is in the member's directory, online and advertises `chat.send`. Otherwise the chat stays readable with one short reason. Edits, forks, cancel, question answers and approvals are not offered in this view yet.

The ordinary composer of a local Space keeps creating chats on the window's daemon. A local project linked to a backend Space, while that backend account is signed in, has Shared chats in its rail (the same shared chat screen, with Local chats to go back), and its composer's machine menu enables the linked backend's eligible machines: a pick opens the shared new-chat form on that machine. The local composer itself never sends to another machine.
