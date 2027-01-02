# The contract of integrations and the real services

How GitHub, GitLab and Slack would fill each part of `IntegrationModule` (`packages/integrations/src/module.ts`), read from the documents of these services in January 2027. GitHub is built in since then ([github-module.md](github-module.md)). GitLab and Slack are not. The second table lists where the contract bends.

## Each part

| Part | GitHub | GitLab | Slack |
| --- | --- | --- | --- |
| Connect | The ID and the key of a GitHub App, the installation, the secret of its webhook | The address, a project or group access token. The module makes the webhook | The bot token and the signing secret of a Slack app |
| Signature | `X-Hub-Signature-256`, HMAC of the body | `webhook-signature`, HMAC of ID, time and body (19.1). Before it `X-Gitlab-Token`, the secret itself | `X-Slack-Signature`, HMAC of `v0:time:body` |
| Delivery ID | `X-GitHub-Delivery`, the same when sent again | `webhook-id`, or `Idempotency-Key`, the same when sent again | `event_id` in the body |
| Time | Only in the payload, such as `updated_at` of a pull request | `webhook-timestamp`, signed | `X-Slack-Request-Timestamp`, signed |
| Waits for the answer | 10 seconds, does not send again by itself | Sends again, switches off after failures in a row | 3 seconds, sends again three times, switches off when most fail |
| Events | Pull request ready, label, review, comment, failed checks | The same for merge requests and pipelines | Mention, message in a channel, reaction |
| Conditions | Repository (`find`), base branch, label | Project (`find`), target branch, label | Channel (`find`, required), reaction |
| Before a change | `action` and `label` say what was added | `changes` has both sides | Every event is new |
| Subject | The pull request | The merge request | The thread: channel and `thread_ts` |
| Newest code (`checkout`) | `refs/pull/<n>/head`, its commit, the base, and whether it is a fork | `refs/merge-requests/<n>/head`, the same | None |
| Only for a chat (`reports`) | Checks that failed, with their `commit` | Pipelines that failed | None |
| On the team | May push: `GET /repos/{o}/{r}/collaborators/{login}/permission` | Developer or higher: `GET /projects/:id/members/all/:user_id` | A full member of this workspace: `users.info` |
| Reply | A comment of the App | A note of the token's own user | `chat.postMessage` with `thread_ts` |

## Where the contract bends

| What | Why | What follows |
| --- | --- | --- |
| One address for a whole App | A GitHub App and a distributed Slack app have a single webhook address, and the contract gives each connection its own | An Organization makes its own App with the address of its connection. One App of Clowdy for everybody needs a shared address that finds the connection by the installation or the workspace. That is an addition in front of the intake, and nothing behind it changes |
| A sign-in in the browser | `connect` takes fields that a person pastes. OAuth and the installation of an App are a walk through the site and back | A first version pastes the values. A sign-in needs a start, a return address and a proof that the installation belongs to whoever returns |
| GitHub signs neither the ID nor the time | Somebody who has one signed body could send it again with a new ID | Cloud also keeps the hash of the body and accepts each body once. The module takes the time from the payload |
| No fixed lists | Every condition of the three is found in the service or is a word, such as a branch, a label or a reaction | A condition is `text` or `find`. A list of fixed values would come with the first service that needs one |
| Tokens that run out | Tokens of an installation last an hour and are made from the key, which fits. Rotated Slack tokens last 12 hours and their refresh token works once, and a module cannot change what Cloud keeps | Use Slack tokens without rotation. Rotation needs a way to keep new values |
| GitLab on its own server | The address comes from a person, so Cloud would call any host, including its own network | The GitLab module has to refuse private addresses, also after a redirect. CLO-1358 decides this before a field for an address exists |
| The old token of GitLab | `X-Gitlab-Token` proves who sends and not what was sent | It fits `verify`. The time is then from the payload, as with GitHub |
| A comment of an agent through `gh` | It is posted by the person's account, so Cloud cannot tell it from the person | Only `clowdy automation reply` uses the account of the connection, whose messages start nothing. The skill tells agents to reply with it |
| A pull request of a run | The event can arrive before the device reports the link of the pull request | Cloud waits up to a minute for the link while runs are open, so the chain of starts and the trust are not lost. While a run of an outsider works, other events about something with an address wait up to ten seconds. What a run reported counts as opened by it only until a minute after its end, so made-up links stop the team no longer than that. Runs that wait for a person do not count |
| Slack counts refusals | It switches an app off when most of its requests fail for an hour | A genuine event that starts nothing is answered with success. Only forged, late, oversized and flooding ones are refused |
| Buttons and answers in the service | Answering a question of a run from Slack is a second kind of inbound message | It is not in the contract. A question is answered in Clowdy |

## Rules for the GitHub module

They hold for GitLab as well, and are to be built with the first trigger of this kind (`CLO-1357`).

- **A trigger that no person causes**, such as failed checks, is marked as such by its module. The checks run on what an agent pushed, so it can loop with nobody in between.
- **Its chain is counted by the subject**, also when no run reported the link of the pull request.
- **Its chain never begins anew with time.** The quiet hour is for people who write about a pull request all day, and a slow check is not one of them. Only Run again by a person begins a new chain.
- **The form warns about Anyone.** While a run of an automation for anyone works, what the team opens can end as `starter_unknown`, and a person has to run it again. The form says so next to the choice as soon as it offers such triggers.

To check again with a real account: how Slack treats `<!channel>` in a reply, how long GitLab waits for an answer, and which merge request fields GitLab puts into `changes`.
