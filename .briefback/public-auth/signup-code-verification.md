# Signup code verification evidence

CLO-742, 2026-12-10. Tested working changes with observed HEAD 43ee0c22012ee1b7c7732fb1c61ab1c39235e251 (see hashes below for exact scope); concurrent CLO-745 transport/history changes were preserved and are outside this slice.

- Daemon: `bun test test/backend-public-auth.test.ts test/backend-auth.test.ts test/backend-web.test.ts test/backend-social.test.ts test/backend-upgrade.test.ts --timeout 20000`: exit 0, 49 tests passed
- Web: `bun run test`: exit 0, 67 tests passed
- Web: `bun run typecheck`, `bun run lint`, `bun run build`: exit 0; build reports its large-chunk advisory
- Daemon: `bun run typecheck`: exit 1, existing test/browser-electron.test.ts stdin/stdout stream typings at lines 131, 132, 145, 146; no auth errors reported
- Daemon: `bun run bundle /tmp/clowdy-clo742-signup-bundle`: exit 0
- Biome on changed daemon/protocol paths: exit 0

Regression tests cover verification/session creation, pending credentials denied login, immediate resend limit, consumed challenge, five-attempt exhaustion, browser binding and expiry. Existing legacy email, invitations, recovery, social and desktop consent suites passed. New tests are distinct pending-signup scenarios; existing link-registration tests cannot exercise the browser-cookie/code contract. The existing web signup test was replaced with the credentials-first sequence. Migration fixtures were updated to schema v17.

Inspected Reforma read-only through CodeGraph: SignupPage.tsx and EmailCodeForm.tsx. Clowdy uses its existing shared Input with one-time-code autocomplete and explicit Verify; it has no segmented CodeInput primitive. Live browser, real SMTP, packaged cross-platform and deployment checks were not run. Parent owns independent review. No commits or restarts performed.

## Tested file SHA-256

- `apps/daemon/src/backend/authHttp.ts`: `de129495d6655a7db8a90ab44bf814fe045a4aed6be709a9a70de13d1fdfd2b6`
- `apps/daemon/src/backend/authSchema.ts`: `d82543fa9c83450f24cd38d6e7b5205c5e6b75f826f567aac23de4171ec9cb0b`
- `apps/daemon/src/backend/publicAccounts.ts`: `18cf1f6c5d590ea1104f273b7b3e2d8b7f9d45bfc9486909fc0443161623cd70`
- `apps/daemon/src/backend/store.ts`: `e5a25399e10f3ca729205f7c07ca4eb0f88210f49f6b300336b144981deba6d1`
- `apps/daemon/test/backend-public-auth.test.ts`: `83efc888e2f1d222c093da568e3ecef3a349661c6deb4524aa0ad2fa0f885cea`
- `apps/daemon/test/backend-upgrade.test.ts`: `9f621dd5147f1ea510851a6b59e891e77ee494656f43f026cedad3e3fc8ee8ee`
- `packages/protocol/src/backend.ts`: `0a0ba30b6915eaa93583733d1a64d9f28b0b2d65a981004e88e8d98dc198031a`
- `apps/web/src/EmailAuth.tsx`: `b8774d04511b99e2bef51aded45be0d91a60936a38cf7ed409889cc34954bc80`
- `apps/web/src/EmailAuth.test.tsx`: `63437bcb1c04404f143e5c9a5c96923ab8cb697108176c03a83bb76e1caf9f64`
- `apps/web/src/auth.ts`: `8b07ab7703d3b3bbead1af48726f3422ce37eb25cdf19d2eee44ed0c54d8c106`
