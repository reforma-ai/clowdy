# Backend authentication and authorization review — partial

Revision requested: `f0774a8dc`. This is an incomplete review and must not be treated as a security sign-off.

## Findings

No weaknesses have been confirmed in the portions inspected. This is not a finding that the backend is free of vulnerabilities.

## Areas inspected without a confirmed finding

- `auth.ts` and `authHttp.ts`: password hashing, session and credential lifecycle, desktop authorization, browser origin and CSRF boundary, and browser request size limit.
- `access.ts`: membership and Space access predicates.
- `network.ts` and `web.ts`: opt-in listener configuration, TLS identity validation, and static asset restrictions.
- `server.ts`: located the host, Origin, protocol and authentication boundary; the complete routing and delegated service authorization have not been audited.

## Tests

Run from `apps/daemon` with Bun 1.4.4:

- `bun test test/backend-auth.test.ts --timeout 20000`: exit 0, 11 passed.
- `bun test test/backend-access.test.ts --timeout 20000`: exit 0, 7 passed.
- `bun test test/backend-network.test.ts --timeout 20000`: exit 0, 13 passed.

These tests cover authentication lifecycle, origin and CSRF checks, membership isolation and local listener defaults; they do not establish complete route authorization.

## Not covered

The complete route-by-route audit, machine and invitation services, admin and settings services, store persistence, deployment, remaining requested test files, and a systematic negative-test coverage inventory remain outstanding. No real host was contacted and no exploit reproduction was attempted.
