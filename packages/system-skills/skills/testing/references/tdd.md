# Test-driven development

Work in red-green slices: one failing test, the least code that passes it, repeat. Read this whole page before the first cycle and check each cycle against it.

Read the nearest project guide (`AGENTS.md` or equivalent) first, so test names and interface vocabulary match the area's language. What makes a test good or bad is in [Testing](../SKILL.md#good-tests); what to mock is in [Mocking](mocking.md).

## Seams: where tests go

A **seam** is the public boundary you test at: the interface where you observe behavior without reaching inside. Tests live at seams, never against internals.

**Settle the seams before writing tests.** Take them from the plan or the request, and focus on critical paths and complex logic. When a significant seam is still open:

- Main chat with Grill on: ask with `ask_user`.<!-- skill:orchestrate --> Follow the Grill reference of clowdy:orchestrate.<!-- /skill -->
- Main chat with Grill off: choose within the request and state the choice.
- Thread: decide within the brief. When the choice is your parent's to make, ask with `clowdy thread tell <parent id> "<question>"` and continue with independent work, or end with a `Blocked:` report when nothing else is left.

Record the chosen interfaces in the plan or the task when there is one.

The project's own guide wins: do not add a file, port or wrapper so a test can reach inside. One real adapter does not make a seam; two do (production and test, or two backends). Do not invent `IFooService` for an in-process collaborator you own.

## The loop

1. **Name the break.** Before the test body, name the production change that should make the test fail. Cannot name one: wrong seam. An existing test already fails for it: skip the new test. Same scenario, another part of its outcome: add it to that test and watch it fail.
2. **Red.** Run the test and confirm it fails for the missing behavior, not for a typo or an import error. Errors: fix the harness until it fails for the behavior. Passes at once: fix the test, unless it is a hostile slice (below).
3. **Green.** Write only enough code to pass, with no speculative features. Run the same command and claim a pass only from that output.
4. **Keep or drop.** Apply [Keep or drop](../SKILL.md#keep-or-drop) to the test you just wrote. Rewrite or delete a weak test in this cycle, not in review. Replace any earlier test the new one makes redundant.

One seam, one test, one minimal implementation per cycle. Refactoring is not part of the loop: do it in review, with the tests green.<!-- skill:orchestrate --> The Review reference of clowdy:orchestrate covers it.<!-- /skill -->

## Hostile slices

A passing happy path proves little. After the first slice at a seam, add slices that try to break it. Choose them from the request and the seam's contract before looking at your implementation, using [Hostile cases](../SKILL.md#hostile-cases): a short list of what hurts most, not a matrix.

Each hostile case is its own slice at a settled seam. When a case needs a new seam, or the contract does not say what the safe outcome is, treat it as an open decision and settle it as under Seams. Never invent the outcome silently.

- **Behavior missing:** red first, then fix the code, not the test.
- **Passes at once:** legitimate when existing code already guards the case, but unproven. Name the break, apply it to the production path the test protects and watch the test go red. Then undo exactly that edit, not other uncommitted work. Drop a test you cannot turn red.

## Anti-patterns

- **Implementation-coupled:** mocks internal collaborators, tests private methods or verifies through a side channel, such as querying the database instead of the interface. The tell: it breaks on a refactor that changed no behavior.
- **Tautological:** the assertion computes the expected value the way the code does (`expect(add(a, b)).toBe(a + b)`), so it passes by construction. Take expected values from an independent source: a known-good literal, a worked example or the spec.
- **Horizontal slicing:** all tests first, then all implementation. Bulk tests verify imagined behavior before the code has taught you anything. Work in vertical slices: one test, one implementation, repeat.

## Done

A cycle is complete when:

1. The seam under test is settled: agreed with the user or your parent, or stated explicitly.
2. The new test ran red for missing behavior, or a hostile test that passed at once went red under a named break.
3. The same command ran green after the minimal production change, or after undoing the break.
4. The cycle added no speculative features or bulk tests.
5. The test passes Keep or drop.

A seam is done when each hostile case you chose from its contract is covered by a test that completed a cycle.
