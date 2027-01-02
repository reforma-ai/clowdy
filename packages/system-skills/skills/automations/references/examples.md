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

Started by hand. The tests are a script, so the run cannot go on without them, and two reviewers report to the agent that wrote the fix.

```yaml
name: Fix a bug
description: From the oldest open bug to a reviewed pull request
triggers:
  - { type: manual }
where: { device: Studio Mac, folder: website }
work: { ask: true, tests: true, result: pull request }
flow:
  - agent: lead
    name: Find and fix
    do: |
      Take the oldest open issue with the label "bug". Find the cause, fix it and add a test that fails without the fix.
      If it is a question and not a bug, answer in the issue and stop the run.
      If there are several good solutions, ask a person.
  - script: tests
    name: Tests
    run: bun run test
    if_fails: { tell: lead }
  - parallel:
      - agent: code-review
        name: Code review
        role: Review
        thread_of: lead
        do: Check the changes for bugs. Change nothing, return a list with files and lines.
      - agent: security
        name: Security
        role: Review
        thread_of: lead
        do: Check access, secrets and input in the changes. Change nothing, return a list.
  - agent: close
    name: Finish
    continue: lead
    do: |
      Fix what the reviews found. Ask the reviewers again if much has changed, three rounds at most.
      When all is clean, run the tests and open a pull request. Otherwise open a draft and ask a person.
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
        do: Update dependencies that have safe updates, fix what breaks, commit it and name your branch in the result.
      - agent: docs
        name: Update the docs
        folder: own copy
        do: Find docs that no longer match the code, correct them, commit it and name your branch in the result.
  - agent: join
    name: Bring it together
    do: |
      Merge the two branches that the earlier steps name into this one and resolve conflicts.
      Run the tests and open one pull request. When neither changed anything, say so and stop the run.
```

Say: "Dependencies and docs are now done side by side, and one pull request has both. It does not work until you confirm it."
