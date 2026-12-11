# Desktop clean-worktree removal entry

Implemented against backend 8ed444701, uncommitted. No live removal, Electron, restart, full suite, commit or PR.

## Entry and authority

Selected Changes sidebar offers Remove worktree only for a bound worktree advertising chat-worktree-removal-preview. WorkspaceConnection's loopback/CORS classifier now additionally admits only POST `/v1/spaces/:space/chats/:chat/worktree/removals` and GET `/v1/worktree-removals/:operationId`, gated by that negotiated preview capability. These are backend-owned confirm/status routes, not worker operation names. All other methods, extra query parameters and arbitrary paths remain refused. Existing session authentication/epoch/revocation/backend authority checks remain in force.

HttpTransport has a finite preview/confirm/status port. Preview posts canonical expectedPlace and verifies returned place before confirmation. No caller filesystem path becomes a target. The desktop entry reuses exported native RemoveMessage and ConfirmModalContent, including its archive/default versus permanent-delete switch, destructive focus behavior and path/consequence text. It shows every authorized participant's title and Space/chat ID. It explicitly states clean worktrees only and branch retention; no force, dirty discard, branch deletion or missing-directory cleanup options are invented.

## Outcomes and recovery

The preview's operationId is retained in sessionStorage under the exact connection/backend/account/machine/Space/chat key before confirmation. A synchronous submission latch prevents duplicate confirmation. The one-shot helper falls back only to status on a lost confirmation response, never to another confirm. Pending/unknown/refused results stay in the dialog with Check removal status; confirmation remains disabled. Reopening under the same authorized workspace resumes the retained status read instead of previewing or submitting removal again. Status IDs are checked against the retained operation. Refused operations do not silently start a fresh preview.

Only finalized status invalidates shared backend chat lists, requests the current list, and rechecks the selected workspace. The existing shared-history composition observes that revision and reloads authoritative chat state. No optimistic archive/delete or inferred success from a missing directory is applied. Confirmed scope refresh then withdraws the removed target through the existing binding-status path.

Recovery limitation: status reads currently require an active authorized workspace adapter. The ID survives dialog reload, but this slice does not add an independent machine-session recovery entry after the issuing session/scope is gone. A refused retained operation also requires a future explicit new-preview action to replace it; the current UI favors preventing replay. These limits are visible as retained operation/status errors rather than guessed success.

## Verification

- Desktop typecheck: exit 0 after the transport spread correction and recovery-helper additions
- Scoped Biome on changed main/transport/shared UI/store/history/tests: exit 0; final display/action formatting also checked
- Locked affected workspaceConnection.test.ts, RemoveWorktreeDialog.test.tsx, useRoutedWorkspace.test.tsx and httpTransport.test.ts: exit 0, 134 tests in four files
- Final focused removalOutcome.test.ts + workspaceConnection.test.ts: exit 0, 25 tests in two files (the connection suite overlaps the preceding run)
- Added allowlist tests verify finite backend-owned confirm/status shapes and reject wrong method/query expansion
- Added outcome test verifies ID retention occurs before confirmation and a lost response causes exactly one confirm plus one status read

No actual Git removal was exercised. New removal-dialog end-to-end rendering, session loss/reopen recovery and backend list disposal were not run live. Existing native dialog tests cover the reused confirmation content, while the new helper test covers no-replay behavior. Earlier broken-worktree behavior remains unchanged and does not trigger disposition automatically.

Parent integration added a fresh preview action after a confirmed refusal and removed a duplicate status request on a lost response. Finalized status now clears the retained operation independently of list refresh. The affected removal helper and dialog suites passed 59 tests. Desktop typecheck, scoped Biome and diff whitespace checks passed.
