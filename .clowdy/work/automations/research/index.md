# Automations and software factories: research

Snapshot: 2027-01-01, source at `5e7dc0bd1`. Source and public documentation only: no automation, live daemon flow or competitor product was run. Refreshes the November 2026 research (`git show 993eb946b^:.briefback/agent-factory/research/automation.md`), which predates backend-owned tasks, labels, assignees and backlog.

Tasks: `CLO-279` (epic), `CLO-282` (schedules), `CLO-285` (task rules), `CLO-284` and `CLO-287` (Linear), `CLO-414` (workflow runs screen), `CLO-1141` (shared roles).

## Current behavior

- No calendar scheduler and no rule engine. `apps/daemon/src/runs/scheduler.ts` only allocates run slots.
- Start task opens a draft (`packages/app/src/features/tasks/commands.ts:67`). A real start is `chat.create` then `chat.send`.
- The daemon already messages its own chats unattended: `runs/prTriage.ts`, `runs/ciRuns.ts`, `runs/autopilot.ts`. Reusable pattern: a stored fingerprint and counter, a pure decision, then `sendMessage` in the same transaction.
- The backend owns tasks. A user without an account has no backend, so can have schedules but not task rules.
- `task_events` records actor, field, from and to with each change, but stores display names, has no Space column or consumer cursor, and has no event for "dependencies closed".
- `machine_requests` is durable and idempotent, but its only operation is `machine.ping`, and undelivered requests expire after 1 hour at most.
- Worker sockets live in one backend process, so dispatch across replicas needs design.
- The Automations service user is a member row with access grants. It has no credential, its chats would be visible to nobody, and Personal organizations do not have one.
- One live claim per task is enforced, but claiming is optional, has no expiry, and ignores dependencies.
- Questions time out (10 minutes by default) and take the recommended option. That timer is lost on a daemon restart. Approvals never time out.
- Ordinary chats have no time, token or cost cap.
- A Space shows one screen (`packages/app/src/shell/Outlet.tsx`). Tasks is a side panel tab. Workflow runs have an API and events but no UI.

## Constraints

1. Task rules need the backend. Execution needs an online daemon.
2. Transcripts stay on the machine, so central history is metadata.
3. Older devices reject unknown operations: dispatch checks capabilities, and new daemon commands need a relay policy entry.
4. Agents change tasks too, so rules need loop protection.

## Market

Most products converge on: schedule plus events plus webhook, each run a normal session, output that stops at a PR, a worktree per run, Run now and pause, creation by chat and from templates.

They disagree on overlap (parallel, skip, queue, cancel older), missed runs (one catch-up, alert, manual retry), fresh or continuing chat, and default cost caps.

"Software factory" has no agreed definition. The mainstream sense is a supervised pipeline (triage, spec, implement, review, PR) with human gates. "Dark factory" means no human code review.

Documented failures:

- [Duplicate PRs](https://forum.cursor.com/t/automation-keeps-opening-duplicate-prs-for-the-same-bug-when-previous-pr-is-not-merged/161645) for one bug while the first waits for review
- [Silently dropped local runs](https://github.com/anthropics/claude-code/issues/73927)
- [Approval deadlocks](https://github.com/anthropics/claude-code/issues/61015)
- [Prompt injection from a public issue](https://infoq.com/news/2026/07/gitlost-github-prompt-injection)

Closest references: [Paperclip](https://raw.githubusercontent.com/paperclipai/paperclip/master/README.md), [Paradev](https://docs.paradev.com/automations), [Symphony](https://raw.githubusercontent.com/openai/symphony/main/SPEC.md), [Warp Factories](https://docs.warp.dev/platform/software-factory/), [Factory.ai](https://docs.factory.com/software-factory/automations.md).

Openings for Clowdy (inference): the task as the duplicate key, an honest record of every due run, scheduling that respects subscription limits, a pause when too many PRs await review, review by a different provider, and one stop control for triggers, queue and active runs.

## Not verified

Competitor pages were read through extraction, so check wording before quoting. No vendor publishes template usage. Provider terms for unattended subscription use, production replica count and service user GitHub access were not checked.

## Check of the user's draft specification (2027-01-01)

The user supplied a draft ("Workflows & Automations") and asked for it to be challenged before it is settled. Source reading only, `origin/next` had nothing newer than `5e7dc0bd1`.

### Draft statements against the code

| Draft says | Code says |
| --- | --- |
| Organizations have their own devices | Partly. A machine still has one human owner (`ownerUserId`). It is attached to an Organization with an access mode, one of which is `automations` (`packages/protocol/src/backend.ts`, `resourceAccess.ts`) |
| Everyone with rights opens a run's chat | Not today. A chat is visible only to its exact owner (`apps/daemon/src/actor.ts`), the machine owner included. A run as the Automations account would be visible to nobody |
| Delegation moves to the Organization | Half built. The backend already stores delegation roles as Organization policy and Space override (`backend/settings.ts`, `backend/README.md`, Scoped settings). The execution daemon does not read them. See `CLO-1141` |
| A task can have several assignees | One assignee, and it must be a user (`assigneeUserId`, `backend/taskSchema.ts`) |
| "Workflow" is the entity name | Taken: agent-authored JavaScript workflows have a CLI group, storage, protocol and a planned runs screen (`apps/daemon/src/workflows`, `CLO-414`) |
| GitHub and GitLab triggers | GitHub: the backend can mint App installation tokens for clones, but receives no webhooks. GitLab: connections live on devices only, the backend has none. Slack: nothing |
| All triggers are processed in Cloud | Possible, but people without an account then get no automations, and the backend has no scheduler or event consumer yet |
| Cancel a run and wait until it has stopped | Needs the device online. An unreachable device cannot confirm a stop |

### Contradictions inside the draft

- One active run per workflow with "cancel previous" by default breaks the draft's own bug fixing and code review cases: the second ticket or PR would cancel work on the first.
- "Any success ends the step" has no meaning yet for an agent: a finished turn does not say whether the work succeeded.
- Same Chat keeps one chat and its worktree, while one run can have several agent steps.

## Telling team members from outsiders

- GitHub answers a person's access to one repository: [`GET /repos/{owner}/{repo}/collaborators/{username}/permission`](https://docs.github.com/en/rest/collaborators/collaborators) returns `admin`, `write`, `read` or `none`. Which App permission it needs was not found in the documentation.
- GitLab: [`GET /projects/:id/members/all/:user_id`](https://docs.gitlab.com/api/project_members/) includes inherited members. Developer is `30`, Maintainer `40`, Owner `50`.
- Slack: the [user object](https://docs.slack.dev/reference/objects/user-object) marks guests (`is_restricted`, `is_ultra_restricted`) and names the person's workspace (`team_id`). `is_stranger` alone is not enough: it is false for outside people in a shared channel.
- A chat already has a work mode policy to reuse: `AutopilotPolicy` in `packages/protocol/src/domain.ts` covers level, permissions, questions, tests, reviews and delivery.

## Can a run be limited to reading and commenting?

Not reliably today. Source reading only.

- The daemon has no isolation: no container and no operating system sandbox of its own.
- Claude Code: a role can really remove the shell, file edits, web and sub-agents from a session (`CLAUDE_NATIVE_TOOL_CATEGORIES`, `packages/protocol/src/commands.ts`). Reading files stays, and the code comments say this is no sandbox.
- Codex: its own read-only mode exists (`apps/daemon/src/providers/codex/index.ts`). Other agents have no channel Clowdy can check.
- Even a read-only agent can read a secret on the device and put it in a public comment. Real protection needs isolation: a container or a separate machine without secrets.
- "Team" is a check of the author, not of the content: an author who can push is trusted. Bots such as Dependabot are not people with access and need to be named explicitly.

## Independent review of the plan

A fresh reviewer compared the first plan with the code. Items marked * were checked again in the source by the coordinator.

- * A device in `automations` mode admits only its owner and the service account (`backend/resourceAccess.ts`), and a member who is admitted can open a terminal (`http/terminals.ts`). Chat access needs its own narrow grant.
- * Team push and PR creation require a signed-in client who owns the chat (`backend/http/routes/githubExecution.ts`).
- * Only `pending` machine requests expire. `delivered` ones are sent again after a reconnect, and the worker checks only the type of `expiresAt`. A late duplicate start is possible.
- * Requests, including a cancel, fail once the requester loses access (`backend/machines/requests.ts`).
- * Binding a GitHub installation needs the server administrator (`backend/github.ts`).
- Preparing a Space on a device needs a client and a live tunnel (`backend/http/routes/machines.ts`).
- The request channel allows 64 KB payloads, 256 KB results, 100 open requests per device and 32 operations at once, and fails a running request on a daemon restart. It suits start, cancel and query, not a whole step.
- No code fetches a PR head for a new worktree.
- Roles and usage limits are one settings object that is replaced whole.
- Both databases use one sequential schema version, so parallel stages would collide on it.

## Competitor study

[Obvious](obvious.md), a cloud software factory, with a comparison and proposed changes to the plan.

## Challenge of decisions 22 to 28

A fresh agent and the coordinating chat checked the added rules on real stories. What changed in the specification:

- Delivery by the last Agent step published work before a later Script ran. Delivery is now Clowdy's own action at the end.
- "Found a problem" and "could not check" were one outcome. Only the first returns work now.
- An approval showed only the agent's words. It now shows the changes and is tied to a commit.
- "An agent cannot approve or merge" was not true for an agent with a full shell: today's prompts already tell agents to run `gh pr merge` (`apps/daemon/src/runs/prTriage.ts:228`). The limit is now stated.
- The one hour limit for an offline device would have failed a run that someone had just answered.
- The phone has no waiting list, and the computer's list needs a connected device (`packages/app/src/stores/ActivityStore.ts:174`).
- After a daemon restart the next turn of a session has no known cost (`apps/daemon/src/engine/acp/mapper-core.ts:886`), and the total skips it (`apps/daemon/src/runs/service.ts:1934`).

These were read in source. No automation exists yet, so nothing was run.
