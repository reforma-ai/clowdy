# Ready automations and changes to them

Start from the nearest one. Replace `device` and `folder` with names of this Space, and the commands with those of the project.

## Nightly upkeep

One agent, one pull request, nobody to ask at night.

```yaml
name: Nightly upkeep
triggers:
  - { type: schedule, days: [mon, tue, wed, thu, fri], at: "03:00", timezone: Europe/Madrid }
where: { device: Studio Mac, folder: website }
work: { ask: false, tests: true, review: true, result: pull request }
flow:
  - agent: upkeep
    name: Update and fix
    do: |
      Look for small upkeep work in the repository: outdated dependencies with safe updates, failing or
      flaky tests, dead code and stale docs. Choose the one most useful thing, do it and check it.
      When there is nothing worth doing, say so and change nothing.
```

## Fix a bug

The same as the ready one in the app. A task that gets the label in To do starts it, and each task keeps one chat. The tests are a script, so they run every time and the agent that wrote the fix hears when they fail. Two reviewers work side by side as its threads. Ask the user for the label and the test command. Without a label every task in To do would be work for it. When the project has no tests, leave the script out. Take a role for security if the Organization has one, and no `role` when it has no Review.

```yaml
name: Fix a bug
triggers:
  - { type: task, when: { status: [To do], labels: [bug] } }
where: { device: Studio Mac, folder: website, chat: same }
work: { ask: true, tests: true, review: false, result: pull request }
flow:
  - agent: lead
    name: Find and fix
    do: |
      Read the task and find the cause of the bug. Fix it and add a test that fails without the fix. Fix small things yourself and give large ones to threads.
      If it is a question and not a bug, answer in a comment on the task and stop the run.
      If there are several good solutions, ask a person which one to take.
      If the task does not say enough to find the bug, or you cannot reproduce it, ask a person.
      Commit the fix. Do not open a pull request yet: tests and reviews come first.
  - script: tests
    name: Tests
    run: bun run test
    if_fails: { tell: lead }
  - id: reviews
    parallel:
      - agent: code-review
        name: Code review
        role: Review
        thread_of: lead
        do: |
          Check the changes of this run for mistakes, missed cases and missing tests. Fix serious mistakes and obvious bugs at once and commit them.
          Return what is disputable as a list with files and lines, and say what you fixed yourself.
          Do not push and do not open a pull request: that comes after the reviews.
      - agent: security-review
        name: Security review
        role: Review
        thread_of: lead
        do: |
          Check the changes of this run for security: access rights, secrets and input from outside. Change nothing.
          Return what you found as a list with files and lines, or say that there is nothing.
          Do not push and do not open a pull request: that comes after the reviews.
  - agent: finish
    name: Close the findings
    continue: lead
    do: |
      Go through the findings of both reviews. Fix each one or say why it is not a problem.
      Name problems that were there before this change in the pull request and do not fix them.
      If much has changed, ask the same reviewers again, three rounds of review at most.
      When all is clean, run the tests and open a pull request that names the task and says what was checked and what was not.
      If something is still open after three rounds, open a draft pull request and ask a person.
```

## Review a PR

The same as the ready one in the app. It needs GitHub among the connected services of the Organization, and `connection` is its name there. Each pull request is reviewed once, and a tag in a comment goes on in the same chat. Only people who may push to the repository start it. Keep it so unless the user asks for more, since `who_can_start: anyone` lets the words and the code of strangers reach the agent.

```yaml
name: Review a PR
triggers:
  - { type: event, connection: acme, on: opened }
  - { type: event, connection: acme, on: tagged }
where: { device: Studio Mac, folder: website, chat: same }
work: { ask: true, tests: true, review: false, result: nothing }
flow:
  - agent: review
    name: Review
    role: Review
    do: |
      Review the pull request this run is about. Read its changes against the base branch and the code around them. Look for mistakes, missed cases, missing tests and security problems.
      Make sure of each finding in the code before you write it down, and leave out matters of taste.
      Answer once with `clowdy automation reply`: serious things first, each with its file and line and why it matters. When there is nothing to fix, say so in a sentence.
      When somebody tagged you, do what they ask and answer there in place of a new review. When a person of the team asks for a fix, make it, run the tests, commit and run `git push`. Change nothing that nobody asked for.
```

## Check the site

No change to the code, so there is no result to deliver. The script fails the run, and nobody is told through an agent.

```yaml
name: Check the site
triggers:
  - { type: schedule, every: { hours: 6 } }
where: { device: build-server, folder: website, overlap: cancel }
limits: { script_minutes: 10 }
flow:
  - script: smoke
    name: Smoke test
    run: bun run test:smoke
    if_fails: stop
```

## Three changes

Each shows the whole document after the change. What was not asked for stays as it was, the ids too.

### "Run the tests before the pull request, in any case"

The agent keeps its id, and a script and a step that continues its chat follow. Opening the pull request moves to the last step, so it happens after the tests.

```yaml
name: Nightly upkeep
triggers:
  - { type: schedule, days: [mon, tue, wed, thu, fri], at: "03:00", timezone: Europe/Madrid }
where: { device: Studio Mac, folder: website }
work: { ask: false, tests: true, review: true, result: pull request }
flow:
  - agent: upkeep
    name: Update and fix
    do: |
      Look for small upkeep work in the repository: outdated dependencies with safe updates, failing or
      flaky tests, dead code and stale docs. Choose the one most useful thing, do it and check it.
      When there is nothing worth doing, say so and stop the run. Do not open a pull request yet.
  - script: tests
    name: Tests
    run: bun run test
    if_fails: { tell: upkeep }
  - agent: deliver
    name: Open a pull request
    continue: upkeep
    do: Open a pull request that says what was changed and why.
```

Say: "Each night it now runs all tests after the work, and opens the pull request only after that. It does not work until you confirm it."

### "Look at it on Monday morning, and ask me"

Only the trigger and `ask` change.

```yaml
name: Nightly upkeep
triggers:
  - { type: schedule, days: [mon], at: "09:00", timezone: Europe/Madrid }
where: { device: Studio Mac, folder: website }
work: { ask: true, tests: true, review: true, result: pull request }
flow:
  - agent: upkeep
    name: Update and fix
    do: |
      Look for small upkeep work in the repository: outdated dependencies with safe updates, failing or
      flaky tests, dead code and stale docs. Choose the one most useful thing, do it and check it.
      When there is nothing worth doing, say so and change nothing.
```

Say: "It now starts on Mondays at 9:00 instead of every weekday night, and it may wait for your answer. It does not work until you confirm it."

### "Do the dependencies and the docs at the same time"

Both lanes change files, so each has its own copy, and a step after them brings the work together.

```yaml
name: Nightly upkeep
triggers:
  - { type: schedule, days: [mon, tue, wed, thu, fri], at: "03:00", timezone: Europe/Madrid }
where: { device: Studio Mac, folder: website }
work: { ask: false, tests: true, review: true, result: pull request }
flow:
  - parallel:
      - agent: upkeep
        name: Update and fix
        folder: own copy
        do: |
          Update dependencies that have safe updates, fix what breaks, commit it and name your branch in the result.
          Do not push and do not open a pull request: that comes in the last step.
      - agent: docs
        name: Update the docs
        folder: own copy
        do: |
          Find docs that no longer match the code, correct them, commit it and name your branch in the result.
          Do not push and do not open a pull request: that comes in the last step.
  - agent: join
    name: Bring it together
    do: |
      Merge the two branches that the earlier steps name into this one and resolve conflicts.
      Run the tests and open one pull request. When neither changed anything, say so and stop the run.
```

Say: "Dependencies and docs are now done side by side, and one pull request has both. It does not work until you confirm it."
