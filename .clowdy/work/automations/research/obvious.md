# Obvious (obvious.ai): competitor study

Read on 2027-01-01 from public pages, help articles and reviews. The product itself was not tried. Company numbers are its own claims, and many screens on its site are mockups.

## What it sells

A cloud "software factory" called [AutoBuild](https://obvious.ai/autobuild): a request becomes research, a spec, a plan, code, review, QA and a merged PR. Its makers come from Flatfile. Launched on Product Hunt on December 1, 2026 ([383 points](https://www.producthunt.com/products/obvious)). [Price](https://obvious.ai/pricing): $199 or $499 per seat a month plus usage.

## How the factory works

- **Stages**: Research, Spec, Plan, Implement, Review, QA, Deliver, each with an owner role and a gate: a person's approval, green CI, a review check or none ([factories](https://obvious.ai/factories)).
- **Failure**: a failed review returns the build to an earlier step. Retry limits are not published.
- **Small work** skips research and spec.
- **Starts** from chat, a Slack mention, a Linear or GitHub issue, a schedule or a webhook.
- **Proof on the PR**: tests run, screenshots, recordings, API responses, and a reading guide that ranks files by risk.
- **Merge rules**: small, reversible and proven changes can merge without a person. Sign-in, permissions, billing and customer data always need one ([FAQ](https://obvious.ai/autonomous-faq)).
- **Inbox**: one place for every question, approval and review that holds up work, with snooze ([help](https://help.obvious.ai/work/the-inbox-asks-that-need-you)).
- **Learning**: repeated corrections become a proposed rule or check that a person approves, at most three a day ([self-improvement](https://obvious.ai/self-improvement)).
- **Numbers**: PRs per week, time per stage, spend per task, a daily digest.
- **iPhone and CarPlay**: answer, approve and start work by voice ([mobile](https://obvious.ai/mobile)).
- **Setup**: connects the repository, builds a cloud sandbox and checks that the project runs.
- **Liability cover** up to $1M on Pro, with exclusions.

## What users report

Two hands-on accounts were found. The dev.to review is a copy of the first.

- [Stephan Miller](https://www.stephanmiller.com/obvious-autobuild-review-green-tests-broken-feature/), free trial month: good spec and code, about 35 minutes from task to merge. But tests passed while the feature was broken, because they never used the real client. It merged its own PR before a review by default. Docker was not available in its sandbox. The waiting status misled, and three cost figures did not agree.
- [Melanie Crissey](https://www.melaniecrissey.com/blog/5-hours-at-the-software-factory/), at a company hackathon in September: parallel work was useful. The interface was slow, the spec long and generic, the UI result poor, and there were merge conflicts.

## Against our plan

| | Obvious | Our plan |
| --- | --- | --- |
| Where work runs | Its cloud. "Every job runs on our infrastructure" ([vs](https://obvious.ai/vs)) | The user's own devices and servers, with the real environment |
| AI accounts | Its credits. The team says on Product Hunt that Claude Code, Codex and local models can be linked. The help pages read do not explain it | The user's own subscriptions, several providers |
| Price | Per seat plus usage | Open source |
| Ready factory on day one | Yes | No, an empty form |
| Failed check goes back to the coder | Yes | No, the run fails |
| Approval before the next stage | Yes | Only if the agent decides to ask |
| Proof attached to the result | Yes | No |
| One place for everything waiting | Yes | Per Space only |
| Spend per run | Yes, one reviewer could not reconcile it | Not planned, though agents already report usage (`RunUsage`) |
| Automatic merge by risk | Yes | No |
| Learning from corrections | Yes | No |
| Isolation | A sandbox per task | No |
| Roles, parallel work, chat behind each run, own steps | Yes | Yes |

## Changes to our plan

Accepted by the user for the first version (decisions 22 to 27):

1. Three ready automations: fix a bug, review a PR, scheduled upkeep
2. A failed step can return work to an earlier Agent step with the reason, up to 3 times. This replaces the draft's rule against loops
3. A step can require approval before the next one, using the same waiting mechanism
4. Proof on each run and PR: what was checked, how, with screenshots for UI, and what was not checked
5. One list of everything waiting across Spaces, from the existing "waiting for you" indicator, and answers from the phone
6. Tokens and cost of each run

Later: merge rules by risk, learning from corrections, a factory dashboard, isolated runs.

Lessons from the complaints: never merge by default, test the real user path and not only a convenient one, say exactly what a run waits for, and show one cost figure.
