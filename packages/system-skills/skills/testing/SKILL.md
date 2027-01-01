---
name: testing
description: "How to write, review and refactor tests that catch real breaks and survive harmless change, and how to work test first. Use before adding or changing tests, when judging whether a test is worth keeping, when choosing what to mock, and for red-green TDD."
---

# Testing

A test earns its place when it fails on wrong behavior, survives harmless change and catches something no other test does.

Read these when they apply:

- [TDD](references/tdd.md): working test first, one red-green slice at a time.
- [Mocking](references/mocking.md): deciding what to mock, or shaping an interface so a boundary can be replaced.

Use the project's test runner, helpers and conventions; its own test rules win over this guide. Follow the chat's Run tests setting for how much to run. When it is off, skip routine runs, say in the report what was skipped, and still run a focused test when the change genuinely needs one.

## Before adding a test

Search the relevant suite for tests of the same behavior, interface or fixture setup.

- An existing test covers the same scenario: extend its outcome instead of repeating the setup and action.
- The scenario is distinct: add a separate test or case in the closest suitable suite, and reuse its setup when that keeps the test clear.
- Different outcomes, isolation needs or side effects can justify a standalone test. Do not combine distinct scenarios just to reduce the count.

When you add a standalone test, note briefly in your report the closest existing test and why it could not be extended, or that none was found.

## Good tests

Test through real interfaces, not mocks of internal parts.

```typescript
// GOOD: observable behavior
it("should confirm checkout for a valid cart", async () => {
  const cart = createCart();
  cart.add(product);
  const result = await checkout(cart, paymentMethod);
  expect(result.status).toBe("confirmed");
});
```

- Checks behavior callers care about, through the public API only.
- Survives internal refactors. The name says what happens, not how.
- Covers one scenario: one action under test, with its whole outcome (result and side effects) asserted together as one expected value rather than a run of field checks. Leave wording out of that value (see Copy-coupled). Different actions, or inputs with different outcomes, are different tests.
- Stays plain: the values that matter are literal in the test. Helpers build setup, not the expected value. No loops or conditionals in the body; one test per row of a case table (`it.each`) is fine.

## Bad tests

### Implementation-detail

Coupled to internal structure.

```typescript
// BAD
it("should call paymentService.process", async () => {
  const process = vi.fn();
  await checkout(cart, { process });
  expect(process).toHaveBeenCalledWith(cart.total);
});
```

Red flags: mocks of internal collaborators, private methods, call counts or order, a name that describes how, verifying through a side channel instead of the interface.

```typescript
// BAD: bypasses the interface
it("should save the user to the database", async () => {
  await createUser({ name: "Alice" });
  const row = await db.query("SELECT * FROM users WHERE name = ?", ["Alice"]);
  expect(row).toBeDefined();
});

// GOOD: verifies through the interface
it("should make a created user retrievable", async () => {
  const user = await createUser({ name: "Alice" });
  const retrieved = await getUser(user.id);
  expect(retrieved.name).toBe("Alice");
});
```

### Tautological

The expected value restates the implementation, or was pasted from what the code returned. Take expected values from the request, the contract or a worked example.

```typescript
// BAD
it("should sum line items", () => {
  const items = [{ price: 10 }, { price: 5 }];
  const expected = items.reduce((sum, i) => sum + i.price, 0);
  expect(calculateTotal(items)).toBe(expected);
});

// GOOD: independent literal
it("should sum line items", () => {
  expect(calculateTotal([{ price: 10 }, { price: 5 }])).toBe(15);
});
```

### Asserts nothing

Passes for a wrong result: no assertion, or only "did not throw", "returned something", `toBeDefined()`, "rendered" or "was called".

```typescript
// BAD: a wrong total still passes
it("should calculate the total", () => {
  expect(calculateTotal(items)).toBeDefined();
});
```

Pin the value or state change that a wrong implementation would get wrong.

### Copy-coupled

Asserts text, markup or styling that can change without changing behavior: labels, messages, translations, class names, DOM structure, snapshots of rendered trees. The tell: the test fails when someone edits a locale file or switches the language.

```typescript
// BAD: fails when the copy or locale changes
expect(screen.getByText("Save changes")).toBeDisabled();
expect(await submit(form)).toEqual({ error: "Email is not valid" });

// GOOD: stable handles, behavior asserted
expect(screen.getByTestId("save")).toBeDisabled();
expect(await submit(form)).toMatchObject({ error: { code: "invalid_email" } });
```

- Find elements by role or test id. Where text must be queried, have the test's translate function return the key and query by the key; if it cannot, build the query from the key, not a literal.
- Assert state, or the code or type an error carries, not its wording.
- Assert exact text or markup only when it is the contract (a documented API message, CLI output, legal text, generated HTML). Take it from the spec, never from the locale file or the current output.
- Keep a snapshot only when it is small (a few dozen lines) and every line is contract you checked against the spec. Larger ones fail on harmless tweaks and get approved unread.

### Duplicate

Walks a path another test already walks and asserts the same kind of outcome. Merge its assertion into that test or delete it. Typical forms:

- One test per field of a single result, each repeating the setup. Assert the whole outcome in one test.
- Several inputs that reach the same branch and get the same outcome (`null`, `undefined`, a number where a string belongs). Keep one.
- A test whose breaks another test at the same interface already catches. Keep the one that states the whole outcome.

Inputs that land on different outcomes are not duplicates: each side of a limit (7 and 8 characters) stays.

### Low-value mapping

Asserts a `.map` or an array shape with no behavior in it. Skip or drop it rather than warping production code so a test can reach inside.

## Hostile cases

Tests that try to break the code. Choose them from the request and the contract of the interface, not from the implementation, so they probe what the code must survive rather than what it happens to do. Ask what a careless or hostile caller or environment could do to that interface. Take the few that apply and could really hurt, and skip categories it cannot meet: a pure formatter has no authority or concurrency. Inputs that fail the same way are one case.

- **Input:** empty, missing, wrong type, at and past a limit, duplicated, malformed.
- **Order and repeat:** the same request twice, a retry after partial failure, steps out of order, a stale or already processed target.
- **Concurrency:** two callers on the same state at once.
- **Dependency failure:** a boundary that times out, errors or returns malformed data.
- **Authority:** a caller without permission, or someone else's data.

Each hostile test asserts the safe outcome the contract promises: rejected with a specific error, data unchanged, one side effect at the system boundary and not two. "Did not throw" is not an outcome. When such a test fails against code you believed correct and the contract promises that outcome, it found a bug: fix the code, not the test.

## Keep or drop

Keep a test only when all three hold:

1. **Fails on wrong behavior.** Break the production behavior it covers (wrong branch, missing side effect, empty return, no-op) and it goes red. Otherwise it asserts nothing or restates the code.
2. **Survives harmless change.** Rewording copy, switching locale, renaming a class, reshaping markup or refactoring internals leaves it green. Otherwise it is coupled to copy or implementation. Text or markup that is the contract is not a harmless change.
3. **Catches something no other test does.** First fold tests that repeat one scenario's setup into one whole-outcome test. Then some realistic break must turn this test red and leave every other test at the same interface green. Otherwise it is a duplicate: delete it, and of two that overlap fully keep one.

When unsure, apply the break, run the tests and undo exactly that edit. Covered lines do not decide this: the same lines can carry different outcomes.

Rewrite a failing test at a stable handle, merge it or delete it. A missing test is better than one that passes for the wrong reason.
