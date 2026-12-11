# Routed local branch create/delete

Implemented as an uncommitted backend/protocol/native-service slice. Renderer changes were left untouched. Managed-preview relay remains blocked on verified native listener authority; its design is preserved.

## Delivered

Finite negotiated POST routes below `/v1/workspace-sessions/:session/spaces/:space/chats/:backendChat/git`:

- `/branch-create`: strict `{expectedPlace, expectedHead, branch, create:{start:'current'|'default'}}`
- `/branch-delete-preview`: strict `{expectedPlace, branch}`; native preview only, no mutation admission
- `/branch-delete`: strict `{expectedPlace, branch, localCommit, localUnmerged?:true}`

No remote fields, caller targets, arbitrary command, switchTo or force flag are admitted. Native unmerged confirmation remains necessary: localUnmerged true explicitly confirms deletion at the previewed exact tip. Branch deletion cannot switch checkout or delete a current/held/base branch. Create uses native `git branch --no-track`; it does not change the selected worktree or its recorded branch identity. Shared repository refs are intentionally visible across worktrees.

Existing full-machine owner/grant and readable backend chat authorization applies before dispatch, at one-shot admission and before returning. Worker independently resolves membership and canonical binding, then compares expectedPlace. Native create/delete admission runs inside existing place and repository locks after asynchronous validation. Create pins HEAD and resolved base, rechecks target refs/base after admission and invokes the synchronous final binding validator before Git. Delete reruns native preview, expected-tip/holder/base/unmerged checks after admission, then invokes the final binding validator before local ref deletion. Native no-options behavior and linked-project route guards are unchanged. No replay or native credential fallback is added.

## Verification

One focused routed fixture was run; an initial failure showed the intended unmerged-confirmation refusal. After the test supplied that existing native confirmation, the final run passed: `bun test ./test/backend-chats.test.ts --timeout 20000 -t 'full machine sessions resolve'` from `apps/daemon`, 1 test / 101 assertions / exit 0.

New coverage: owner create/preview/delete, granted member create, wrong HEAD/place refusal, stale deletion tip, remote deletion field refusal, and queued create AND delete denied after grant revoke while the native write line is held. The would-be created branch stays absent; the would-be deleted branch remains. The same fixture retains full-trust/scoped/private/machine/Space/mapping, sibling-worktree and linked native write denial coverage from earlier slices.

Protocol typecheck passed (exit 0). Seven changed files passed scoped Biome; diff whitespace check passed. Daemon typecheck exits 1 with existing outside-path errors in browser-electron/interactive-execution-diagnostics tests and imported desktop transport/filesystem types; no changed-path diagnostics. Independent source review found no confirmed bypass. No broader suites were run per the user's minimal-verification request. Negotiation uses distinct capabilities outside the unchanged legacy base set; it was inspected rather than separately rerun here.

## Remaining

Clean local switch is not advertised. Its native active-run/dirty/worktree checks and optional stash paths need an admission boundary with final post-await safety revalidation; exposing it now would widen this slice. Managed stash recovery and worktree lifecycle retain the prerequisites in `chat-scoped-local-git-worktree-contract.md`. Team push remains pinned to the existing actor-aware backend identity. Preview listener ownership remains a concrete blocker. No Electron, live host, app restart, full suite, commit or PR.

Tested base: `e81462bc1916b1b35d167b249d98e275241253fa` plus changed-file SHA-256:

```text
88b882d72b41e6e91fede116d0b3ec82c5cb82a0ff1c7c340aac787ca851fbf7  packages/protocol/src/backendWorkspace.ts
1676bcdcac1da7211fe556c22456fd2c6601550dea817615bfbad6e840be5eb8  apps/daemon/src/backend/worker/gitActions.ts
0329350563f32a7889da36ef42ea8a3b4415c8ec4c5cbf031248e41d316f5b6e  apps/daemon/src/backend/worker/workspace.ts
e0d655eb7b27de94a143463bf3ac268db34ff8a1c8b18f635373821929fee18e  apps/daemon/src/backend/workspace/sessions.ts
778f61fa61404df7aca0529abc101f9adecfbbf94bebca8a457bc015b62e954a  apps/daemon/src/daemon.ts
1f088213274a188bd7aa3ab0fa142308d92208d1b2d254d26aa20c7cee38e145  apps/daemon/src/git/switch.ts
f0f781fa3a062e98ce2984d5967243e9f4d497195c19a1bcca580c43f0d7d6a8  apps/daemon/test/backend-chats.test.ts
```
