# Stage 3 invitation verification

Task: `CLO-672`. Integrated baseline: `32ce0e1e9`. Branch:
`kachurun/organization-member-and-invitation`. The canonical plan is unchanged;
the parent integrates this branch and records Stage 3 completion there.

## Scope and observations

The backend owns invitation issuance, scoped listing, withdrawal, expiry and one-use
acceptance. Existing authenticated accounts keep their identity across Organizations;
invitation-only registration atomically creates an individual account/password and
membership. No email assertion selects an account. No public signup, mail delivery,
new execution operation or full Organization management page was added.

The minimal browser page clears `#invite` from history, inspects Organization/role/
Space scope, and requires explicit acceptance as the current session. A new person
can create an account through the invitation and sign in afterwards. Secrets stay
in memory. Existing same-origin, cookie-plus-origin-proof and write-CSRF guards stay
in place; native bearer endpoints retain their Origin/protocol guards.

Schema 12 adds invitation storage. Disposable populated v9, v10 and v11 fixtures
exercise migration and compatible private backups while retaining identities and
task data. Generic installer recovery fixtures are separate from packaged upgrade
coverage. No packaged old-binary execution or separate-process migration race was
performed.

Independent review covered the web and backend flows. It found an existing global
account lookup newly exposed through browser membership management: an administrator
could distinguish unknown accounts from unrelated accounts. The scoped membership
check now precedes that lookup, with a regression fixture. Expiry transitions and
audit inserts now commit together. These are in-scope review fixes.

## Browser checks

On the baseline plus Stage 3 changes, all commands below exited 0:

- `bun run --cwd packages/icons build` prepared generated icon packs missing in
  this fresh worktree; the first web test collection had failed on their absence
- `bun run --cwd apps/web test`: 17 tests passed across auth, account operations
  and invitation acceptance
- `bun run --cwd apps/web typecheck`
- `bun run --cwd apps/web build`: production assets built; Vite reported a
  nonfatal bundle-size warning (the main bundle exceeds 500 kB)
- Scoped `bunx biome check` on changed web TypeScript files

The new invitation component suite is separate from the existing account/desktop
suite because explicit invitation acceptance and invitation-only registration have
a distinct lifecycle. It covers authenticated consent/CSRF, existing-account login
without implicit acceptance, registration followed by login, unavailable links,
secret removal and text rendering of untrusted Organization names.

## Limits

Synthetic accounts, disposable databases and local test servers only. No real data,
running app, live credentials, external host, packaged backend, real TLS, actual
browser visual/layout inspection, or native desktop end-to-end flow was used.
Full repository tests were not run. Stage 4 owns full Organization management pages;
Stage 8 owns packaged and real-browser/native acceptance. Expiry records transition
lazily when an administrator lists or revokes invitations; expiry is enforced on
every acceptance regardless of that stored state.

## Final integrated checks

Tested source: `32ce0e1e9` plus the reviewed Stage 3 working-tree changes in
`apps/daemon/src/backend/{auth,authHttp,store,invitations,invitationsSchema}.ts`,
`apps/daemon/test/{backend-invitations,backend-upgrade}.test.ts`,
`packages/protocol/src/backend.ts` and `apps/web/src/{App,auth,InvitationAccept}`
with their tests. Documentation changes cover this record, `auth-contract.md` and
the backend/server READMEs. No other source or dependency changes were present.

Final integrated commands on macOS with Bun 1.4.4, all exit 0:

- `bun test apps/daemon/test/backend-invitations.test.ts apps/daemon/test/backend-auth.test.ts apps/daemon/test/backend-access.test.ts apps/daemon/test/backend-upgrade.test.ts apps/daemon/test/backend.test.ts apps/daemon/server/roles.test.ts --timeout 20000`:
  74 passed, 468 assertions across six files
- `bun run --cwd apps/daemon typecheck`
- `bun run --cwd packages/protocol typecheck`
- `bun run --cwd apps/web test`: 17 passed across three files
- `bun run --cwd apps/web typecheck`
- `bunx biome check` covering all 13 changed/new TypeScript files: no findings
- `git diff --check`

Observed lifecycle checks include concurrent registration and HTTP acceptance by
separate authenticated accounts (one winner), revoked/expired rejection,
All/Selected access across Organizations and future Spaces, role and scope changes,
membership removal, task/user authorization denial, unrelated membership survival,
last-administrator protection, native/browser request boundaries and secret-free
metadata/audit. Review regressions verify identical denial for unknown/unrelated
accounts and rollback of expiry state if its audit insert fails.
