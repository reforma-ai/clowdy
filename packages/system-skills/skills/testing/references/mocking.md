# Mocking

Mock at **system boundaries** only:

- External APIs: payment, email, third parties.
- Time and randomness.
- Databases and the file system sometimes. Prefer a real test database or a temporary folder when it is cheap.

Do not mock your own classes and modules, internal collaborators or anything else you control.

Use the project's test runner and its mock helpers. Do not add a second runner.

## Design for mockability

**1. Pass the boundary in**, only when a second adapter is real (production and test, or two backends).

```typescript
// Easy to mock
function processPayment(order: Order, paymentClient: PaymentClient) {
  return paymentClient.charge(order.total);
}

// Hard to mock
function processPayment(order: Order) {
  const client = new StripeClient(process.env.STRIPE_KEY);
  return client.charge(order.total);
}
```

Do not invent `IFoo` for an in-process collaborator you own just so a test can mock it.

**2. Prefer one function per operation over a generic fetcher.**

```typescript
// GOOD: each function can be mocked on its own
const api = {
  getUser: (id: string) => fetch(`/users/${id}`),
  createOrder: (data: OrderInput) =>
    fetch("/orders", { method: "POST", body: JSON.stringify(data) }),
};

// BAD: the mock needs conditional logic
const api = {
  fetch: (endpoint: string, options?: RequestInit) => fetch(endpoint, options),
};
```
