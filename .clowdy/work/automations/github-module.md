# The GitHub module

Design of `CLO-1357`, written before its code. It builds on [integrations.md](integrations.md), [github-access.md](github-access.md) and decisions 10, 11, 13, 17, 21 and 70 to 84. GitHub's public documents were read on 2027-01-02. What they do not say is marked **to check**. No code here has met a real GitHub yet, and what was read from it is in The real App.

## In short

- An administrator proves in the browser that they own the GitHub account where the App is installed. One installation belongs to one Organization.
- Events of the whole App come to one address. The signature is checked first, then the installation names the connection.
- Two triggers: **Pull request opened** and **Agent tagged**. Both listen to the repository of the automation's folder, so there is no choice of repository.
- A tag goes to a chat when one is responsible for the pull request, and otherwise starts a run.
- Failed checks only wake the chat that opened the pull request. They start nothing.
- Cloud names the exact commit of a run. Clowdy never checks out the code of a fork: the agent reads it from a local ref, and the worktree stands on the base branch. Nothing is pushed to a fork.

## Decisions

### 1. Proof that an installation is theirs

The round trip of the social sign-in (`backend/social.ts`) is the pattern: a `state` used once, PKCE, and a cookie that ties the return to the browser that began.

1. **Connect GitHub** in the app opens `/connect/github?organization=<id>` of Cloud in the browser. The page needs a Clowdy session there of an administrator of that Organization, and shows its name.
2. The page sends the person to GitHub to authorize the App, and GitHub returns a code. Cloud makes a user token of it, reads what it needs and revokes it. The token is never stored.
3. Cloud offers only installations that pass both checks:
   - it is in `GET /user/installations` of this person, and is of our App and not suspended
   - the account is the person's own (same ID), or an organization where `GET /user/memberships/orgs/{org}` says `admin` and `active`
4. The person picks one and presses Connect. Cloud looks again at the session, the cookie, the Organization and the list it kept, and binds it.

Without an installation the page links to GitHub's own install page. The App's Setup URL leads back to the page, which begins at step 2. Its `installation_id` is ignored, since GitHub warns that it can be made up.

| Who tries | What they get |
| --- | --- |
| Somebody who knows an installation ID | Nothing. An ID is never taken from a request unless it is in the list kept for this round trip |
| Somebody with access to the repositories, also their administrator | Nothing. `GET /user/installations` lists it for them, and the second check refuses |
| Somebody who sends their own link to an owner | Nothing. The return needs the cookie and the session of the one who began |
| An administrator of Clowdy who owns the GitHub account | The connection |

- **Two Organizations.** The first one keeps it. The second hears that the installation is connected to another Organization, without its name. Whoever owns the account can always win: uninstalling the App and installing it again makes a new installation.
- **Bound by the operator.** It stays as it is, for Git and grants only, and gets no events. An administrator of the same Organization can go through the proof. That adds the connection and keeps the grants. For another Organization it counts as taken.
- **Disconnect** ends the events, the binding and the grants made with it. The confirmation says so.
- The round trip lives in the memory of Cloud for 10 minutes, as one process is supported. After a restart the person begins again.
- A server with accounts by token only has no browser session, so there only the operator's command works, without events.
- Somebody who stops being an owner on GitHub does not end the connection. Uninstalling the App does end its access.

### 2. The repository of the folder is enough

- A module marks an event with the address of its repository. The core compares it with the folder by `repositoryIdentityOf`, which GitLab can use too. No form asks twice where the work is.
- Saving is refused when the folder has no repository of this service, or when its owner is not the account of the connection.
- A renamed repository starts nothing until the folder has the new address, as with grants today.
- **Grants stay what they are: Git.** Hearing of events, asking who is on the team and replying need only the connection and the automation an administrator confirmed. Cloning, fetching, pushing and opening pull requests need the grant of the folder, otherwise the Git of the device is used. The form warns when neither can push and the result needs it.

### 3. One shared address

`POST /v1/integrations/github/events`, the existing route with the ID of the service in place of a connection.

| Step | Rule |
| --- | --- |
| Before reading | The size (1 MB) and the form of `X-Hub-Signature-256`. A wrong one counts against the sender, as today. The limit of requests for each sender is higher here, since all of GitHub comes from a few addresses |
| Signature | HMAC of the raw body with the one secret of the App, compared in constant time. Only then is anything read |
| Installation | 300 events a minute for each. The next ones are refused, and no other installation notices |
| Nobody connected it | Answered with success and dropped. Nothing is stored or logged but a count, and it does not count as refused |
| Connected | Kept once by delivery ID and by body, as today. Only when an automation waits for this kind of event, or a run reported this pull request |

- The server reads four more settings beside the App's ID and key: the slug, the client ID, and private files with the client secret and the webhook secret. Without them the service is not offered, and Git works as before.
- GitHub waits 10 seconds and never sends again by itself. What comes while Cloud is down is lost, and a tag repeats it. Asking GitHub for failed deliveries is left out.

### 4. What the App needs

| Permission | Access | Why |
| --- | --- | --- |
| Metadata | read | Always there. Who may push (`GET /repos/{o}/{r}/collaborators/{login}/permission`) |
| Contents, Pull requests | read and write | There already. Git, and replies |
| Checks, Actions | read | There already. Checks also gives the event below |
| Issues | read | There already, with write. The documents name it for `issue_comment`, and ordinary comments of a pull request are such |
| **Members** (organization) | read | New. The documents name it for the membership of the person who connects. Nothing else uses it. With it only owners can install the App, which fits |

Events: `pull_request`, `issue_comment`, `pull_request_review`, `pull_request_review_comment`, `check_suite`. Not needed: `push`, `check_run`, `workflow_run`, `status`. Those of the installation come by themselves and are ignored.

App settings: the webhook address and its secret, the callback `/connect/github/callback`, the Setup URL `/connect/github`, a client secret. Every account that has the App already must accept **Members**. Until an owner does, Git works as today and the proof does not.

**The real App** (read by the parent chat on 2027-01-02): it is `clowdy-app` (6104719), installed on all repositories of `reforma-ai`, so the tag is `@clowdy-app`. It has Contents, Pull requests, Issues, Actions and Workflows with write and Checks with read, and no events are switched on. The permission of a collaborator reads as `none` with the type `Bot` for a bot, as `read` for a stranger on a public repository and as `admin` for an owner, which is how the module takes them. `refs/pull/<n>/head` can be read and equals `head.sha` of the API.

### 5. The tag

- `@<slug>` as a whole word, in any case, for example `@clowdy-app please review`. The slug comes from the App's settings, and the form and the trigger show it ready to copy.
- It counts in a new comment, a submitted review and a comment on a line. The path and the line go with the text. An edited comment and the description of a pull request do not count.
- Fenced and inline code, quoted lines (`>`) and HTML comments are taken out before looking. The agent still gets the whole text.
- Comments of the App never count. Other bots count as people who are not on the team.
- GitHub does not complete or notify the name of an App. Only the text matters.

### 6. To the chat or a new run

The first row that fits decides, and only one thing happens.

| The pull request | A tag by the team | A tag by an outsider | Failed checks |
| --- | --- | --- | --- |
| A run opened it | A message to that run's chat. Starts nothing | Nothing | A message to that chat |
| A run about it waits or works, and a new one would replace it | A message to that run | The same when **Who can start** admits them, and the run then counts as an outsider's | Nothing |
| None of these | Starts the automations that listen | Starts those that admit them | Nothing |

- The middle row is for several tags in one review: each comes as its own event, and each would cancel the run before it. It holds only where a new run would replace the old one. With **New chat** side by side each tag starts a run.
- A message waits in Cloud until the run has a chat that can take it. There is no second way of adding to a request.
- **A run opened it** means: it reported the link, it was at work when the pull request was made, and it is not itself about that pull request. So a review that only linked one does not own it.
- Who is on the team is asked of GitHub at that moment: `admin` or `write`. Known outsiders leave no trace. When GitHub does not say, a start is kept as `starter_unknown`, and a message is tried again for up to an hour.
- **The device is away.** The message waits in Cloud for up to an hour. Then it is given up and the run says so in its note. When the chat is gone, the tag is treated as in the last row.
- **Opened by the App.** What the App opens counts as opened by a run and can start a review, with the chain and the trust of that run. Today everything by the own account is dropped. Without a run that says it is its own, it is `starter_unknown`.
- **Who can start** of **Pull request opened** is about the author, also when somebody else adds the label or marks it ready.

**Failed checks.** `check_suite` with `failure` or `timed_out` on the newest commit. The device drops it when it reads the checks of this pull request by itself, as it does today where somebody is signed in, so nobody is told twice. It wakes a chat once for each commit and five times in a row, and only a message by a person begins the count again. This is the rule for what no person causes: it is counted by the subject and never by time. A trigger on failed checks is not offered, so the start of runs needs no such rule yet.

### 7. The commit and the code of outsiders

**Getting it.** Cloud asks GitHub for the pull request just before the start and sends `refs/pull/<n>/head` with the exact commit, and whether it comes from a fork. The run keeps the commit and shows it. The device fetches that ref from `origin`, so a fork needs no second remote and no other access. When the commit is not there any more, Cloud asks again. In a chat that goes on, a clean worktree moves to the new commit. That of a fork stays where it is and only the ref is new. Local changes or commits that are in the way end the run with the reason.

**A fork is read and not checked out.** To check it out is enough to run a stranger's commands. `worktree.init` of its `.clowdy/config.json` wins over the main checkout's (`workspaceSetup.ts`, `readWorktreeConfig`), `core.hooksPath` inside the repository runs its hooks, and the agent's own program loads `.claude/settings.json`, `.mcp.json`, `.codex`, `AGENTS.md` and `CLAUDE.md` of its folder by itself, each provider in its own way. So for a fork:

- The worktree stands on the newest commit of the base branch, with its setup as always. The exact commit of the pull request is fetched into a local ref.
- The agent is told the ref and reads with `git diff <base>...<ref>` and `git show <ref>:<path>`. It is told that this is a stranger's code, and not to check it out or run it unless a person of the team asked. That part is advice, since the agent has full access (decision 21).
- Script steps run on the base. The form and the page of the run say that the code of a fork is read and not checked out.

A branch of the repository itself is checked out and set up as always, since only people who may push can make one.

**Pushing.** For a branch of the same repository, `git push` in the worktree goes to the branch of the pull request, so a tag can ask for a fix. Never by force, and not to the default branch without the grant to merge. For a fork nothing can be pushed there. The agent comments, or opens a pull request of its own when asked.

### 8. Places in the app

```
Settings > Organization
  Connected services
    GitHub   acme            Last event 2 min ago   [...]  Check, Disconnect
    Connect GitHub ↗

Automation > Starts > Add
    Schedule, Task, Manual
    Pull request opened      GitHub
    Agent tagged             GitHub

  Pull request opened
    Base branch    [main            ]
    Labels         [                ]
    Who can start  [The team       v]
    The connection is a field only when two could fit

  Agent tagged
    Write @clowdy-app in a comment of a pull request  [copy]
    Who can start  [The team       v]

Folder > Edit > GitHub access for automations
    Not connected yet.  Connect GitHub ↗     (today: ask the operator)

Run
    Pull request #12 Fix login   commit 3fa9c1e   from a fork, read and not checked out
```

With **Anyone** the warning also says that while such a run works, what the team opens can fail to start and has to be run again.

**Review a PR** stands beside Fix a bug when GitHub is connected. Both triggers, for the team, the same chat for each pull request, result **nothing**. One agent reads the changes against the base, comments with `clowdy automation reply`, and on a tag does what it asks. Its instruction allows a push when a tag asks for a fix, which the result **nothing** leaves to the step.

## The walk of each case

| Case | What happens |
| --- | --- |
| A team member opens a PR that fits | One run on its commit. The review is a comment of the App. New commits start nothing |
| A draft becomes ready, a label is added, the base changes | It begins to fit, so it starts, once for each PR |
| An outsider opens a PR from a fork | Nothing. A team member tags: a run with the trust of the team, on the base branch, which reads the fork's commit from a ref |
| The same with **Anyone** | A run with the mark of an outsider, and everything it makes has it too |
| A team member tags with "fix this" | The same chat goes on, commits and pushes to the branch of the PR, and replies |
| An outsider tags | Nothing, or a marked run with **Anyone** |
| A tag in a PR that Fix a bug opened | A message in its chat with the name of the person. Review a PR stays quiet |
| The checks of that PR fail | Its chat wakes, and repairs it |
| The agent replies with the tag in its text | Nothing. It is the App's own comment |
| An agent comments through `gh` of the device | It looks like the person. The chain of the subject stops new runs after five, as today. Messages to a chat stop after 30, see the known limit |

## What changes

**Contract** (`packages/integrations`, `packages/protocol`)

| Change | Why |
| --- | --- |
| A module may have a shared address: `verify` without a connection, and which account an event is for | One App for the whole Cloud |
| A module may be connected by a round trip in place of fields: where to go, and what the return proves | Proof |
| The list of modules is made with what the server has, not a constant | The App's key and secrets belong to the server |
| An event has the address of its repository and when its subject was opened, and a description says that a trigger follows the folder | Decisions 2 and 6 |
| `checkout(subject)`: the ref, the commit, the branch, and whether it is foreign | Decision 7 |
| An event may be for chats only | Failed checks |
| What the own account opened is no longer dropped | Decision 6 |
| The start of a run carries the checkout, and there is a new operation `automation-run-message` between Cloud and device | Decisions 6 and 7 |

**Cloud, 57 to 58**: `integration_connections."accountKey"`, unique for a service, which finds the connection and keeps an installation to one Organization. `automation_runs.checkout`. Messages wait in `integration_events`, so there is no new table. `github_installations` stays the one place that says whose an installation is, and is written in the same transaction as the connection.

**Device, 93 to 94**: the checkout of a run, the branch a worktree pushes to, and the messages it took with their kind, so one that is sent twice arrives once and wakes can be counted.

## Slices

Each is committed alone and leaves everything before it working. All run against one fake GitHub that signs events, has accounts, memberships, pull requests and a Git server with `refs/pull`. It extends `githubFake.ts` and `gitHubGitServer.ts`.

| # | Slice | Checked by |
| --- | --- | --- |
| 1 | The shared address, the module's reading of events, schema 58 | Documented payloads of every kind. Forged, oversized, flooding, unknown installation. One installation floods and another is served |
| 2 | The proof, its page, Connected services in Settings | Each row of the table in 1, a link carried to another browser, two Organizations, an installation of the operator. Screens in three languages |
| 3 | The two triggers, the form, who can start, replies | Every case above that starts something. Tags in code and quotes. Screens |
| 4 | The commit, forks, pushing to the branch of the PR | Real Git: a fork whose hook, `worktree.init` and agent settings never land in a worktree. Its commit is readable from the ref. A forced push, local changes |
| 5 | Messages to chats and failed checks | Two daemons and a Cloud: several tags in one review, a device that is away, a restart between, the same message twice, five wakes |
| 6 | Review a PR, the texts, the list for the live try | The whole walk with a fake GitHub and an agent. Then the independent security review |

**Built: 1 to 3 (2027-01-02).** What came out differently:

- GitHub sends the person back to the page itself, `/connect/github/callback`, which posts the code with the session of the browser. The walk is bound to that session, so it needs no cookie of its own.
- The module offers itself only where Cloud has web pages, a public address and browser accounts, since the proof needs them.
- When the operator gives an installation to another Organization, the connection of the first one ends with it.

**Built: 4 to 6 (2027-01-02).** What came out differently:

- A commit that cannot be fetched ends the run with the reason. Commits of the agent on top of the pull request stay. A folder that is used as it is (`checkout: existing`) is never moved.
- Where a push goes is kept in the Git settings of the worktree and not in the device's database. Its schema 94 has only the messages a chat took.
- A chat takes 30 tags in a row without a word of a person in the chat itself. Then the run says in a note that a message was not passed on.
- A tag for a run that the device has not taken yet waits with it. After an hour it is handled as if there was no such run.
- A run that opened a pull request answers there by a comment of its own. `clowdy automation reply` goes to where a run came from, and this run did not come from there.
- The message about failed checks names the pull request and the commit, not the jobs. When a suite names several pull requests, only the first counts.
- A reply keeps code as it is only where it is plainly code. In a list and after a line that begins with `<`, an invisible character also follows each `@` in code.
- A reply typed right below a quote, without an empty line, counts as the person's own words, although GitHub shows it inside the quote.

**Known limit.** An outsider's run can comment through the device's own `gh`. GitHub then names the person who is signed in there, so Cloud takes the comment for theirs. A tag in it reaches the chat of a run of the team without the mark of an outsider, and only the limit of 30 tags in a row stops it. It needs an automation that lets **Anyone** start it on a device where `gh` is signed in.

The list for the first try with the real GitHub is [github-live-try.md](github-live-try.md).

## Left out

- A choice of repository, a trigger on failed checks, on a new commit or on an issue
- Reviews with comments on lines, reactions and check marks by Clowdy. A reply is one comment
- Answers to a question of a run from GitHub
- Fetching lost deliveries, two webhook secrets at once, GitHub Enterprise Server
- Noticing by itself that the App was uninstalled. **Check** and every operation say so

## Only a real GitHub can tell

1. Whether the membership can be read without Members
2. What the permission of a deleted account reads as, and whether an App may ask for it with Metadata alone
3. In what order the events of one review with several comments come
4. How the page looks to an owner behind SAML: GitHub leaves out organizations without an active session
5. Whether `check_suite` names the pull request in time, and how many a commit gets with several CI services
6. How soon `refs/pull/<n>/head` has the commit that the event names
