---
name: memory
description: "How to use Clowdy memory: notes about the user and the Space that persist across chats, agents and computers, listed in the system prompt. Read before saving, updating or deleting a note, and before relying on one."
---

# Memory

Clowdy keeps notes that outlive a chat. The system prompt lists them under Memory: name, type and a one-line description. Two scopes:

- **personal**: about the user, in every project and on every computer they sign in to. Only they and their agents see it.
- **space**: about this Space, shared by everyone and everything that works in it.

## Rules first

1. Never save secrets: no passwords, tokens, keys, private URLs with credentials, personal data the user did not ask you to keep. A Space note is visible to every member.
2. Save only what will matter in a later chat and cannot be read from the code, the docs, git history or the task list. The repository is the record of the work; memory is what is not in it.
3. Choose and pass `--scope` explicitly. Use `personal` for individual preferences and `space` for information meant for the Space. Look for an existing note on the subject in the chosen scope and update it when found.
4. Verify before relying: a note can be out of date. Check a note that names a file, a command, a flag or a person's role against the current state before you act on it. When it is wrong, fix or delete it.
5. Only the main chat writes. A thread reads notes and reports what is worth keeping to its parent.
6. Save when the user asks you to remember something, or when they correct you in a way that should hold next time. Do not save on your own initiative more than a few notes per chat.

## Types

| Type | What it holds | Example |
| --- | --- | --- |
| `user` | Who the user is: role, expertise, how they like to work | Senior backend developer, new to the React side |
| `feedback` | Guidance the user gave on how to work, with the reason | Run the focused test, not the whole suite, for one-line fixes |
| `project` | A fact about the work that the code does not show: a decision, a deadline, a constraint | The payments API freezes on 2027-01-15 for the audit |
| `reference` | Where something lives outside the project | The staging dashboards are on grafana.internal, board API latency |

Personal notes are mostly `user` and `feedback`; Space notes mostly `project`, `reference` and team-wide `feedback`.

## Not worth a note

- Code structure, conventions, file paths, architecture: read the code and `AGENTS.md`.
- What was done in this chat, a fix and its cause: the commit and the task say it.
- Progress of the current work: tasks and plans hold it.
- Anything the user said only for this task.

## Writing a note

- `name`: kebab-case, unique in its scope, says the subject (`prefers-focused-tests`, `payments-freeze`).
- `description`: one line, at most 200 characters, that tells a future agent when the note matters. The index shows only this line, so make it specific enough to decide whether to read the body.
- `body`: Markdown, short. Lead with the fact or rule. For `feedback` and `project`, add **Why:** (the reason the user gave) and **How to apply:** (when it kicks in). Convert relative dates to absolute ones.

## Commands

```bash
clowdy memory list                          # both scopes; --scope personal|space for one
clowdy memory read prefers-focused-tests    # the whole note; --scope when both scopes have the name
clowdy memory write payments-freeze --scope space --type project \
  --description "Payments API is frozen for the audit from 2027-01-15; no deploys touching it" --body-file - <<'EOF'
The payments API is frozen from 2027-01-15 until the audit ends.

**Why:** the user said the auditors need a stable build.
**How to apply:** do not merge or deploy changes under services/payments; flag them instead.
EOF
clowdy memory write payments-freeze --scope space --description "Payments freeze moved to 2027-02-01"   # update: fields left out stay
clowdy memory delete payments-freeze --scope space
```

`write` creates the note when the name is new in the scope (type, description and body are required then) and updates it when the name exists. Without a scope it writes to the Space when the project has Space memory, otherwise to personal memory. The index in the system prompt is cut at 150 notes per scope and says how many are left out; `clowdy memory list --scope <scope>` shows them all.

If the command fails because the backend is unreachable, carry on with the work and tell the user the note was not saved.
