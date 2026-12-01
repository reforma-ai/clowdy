# Disk cache while telemetry is off

Research snapshot: 2026-12-01. Question: if `CLAUDE_CODE_GB_DISK_CACHE_WHEN_TELEMETRY_OFF` is set, does Claude 2.1.328 read `tengu_jiggly_blossom` from the temp config, and does the 75-minute resume then attach `clear_tool_uses_20250919`?

It reads the disk map under that variable, together with the predicates below. The resumed request still did not attach the edit. The value `on` was in the same object as a key the process logged as `source: disk`, and the edit list stayed `clear_thinking_20251015` with `keep: all`.

## The predicate

Read from the pinned 2.1.328 binary, the same executable as [the resume probe](sdk-resume-probe.md).

`Qve` (`isDiskCacheReadableWhileDisabled`) is all of:

- `s.CLAUDE_CODE_GB_DISK_CACHE_WHEN_TELEMETRY_OFF`, a boolean env. The parser `Oe` accepts `1`, `true`, `yes`, and `on`.
- `BK() === null`. `BK` returns a string when `CLAUDE_CODE_DISABLE_FEATURE_FLAGS` or `DISABLE_GROWTHBOOK` is set the same way, and null otherwise.
- `qP()`. That is `lUn() !== "default"`. `lUn` returns `essential-traffic` when `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` is non-empty, `no-telemetry` when `DISABLE_TELEMETRY` is non-empty or `DO_NOT_TRACK` passes `Oe`, and `default` otherwise.
- `Bn()`. That is `Te() === "firstParty"`. `Te` returns `firstParty` unless the process is on the gateway slot or one of the Bedrock, Foundry, Anthropic AWS, Anthropic Google Cloud, Mantle, or Vertex switches.

`kp` (`isGrowthBookEnabled`) is `BK() === null && (Ase() || n9())`. `Ase` is the inverse of `_S`, and `_S` is true when `qP()` is true. `n9` also requires `CLAUDE_CODE_REMOTE === true`. With telemetry off, GrowthBook stays disabled and the disk path is the one `getFeatureValueWithSource` can take. If GrowthBook is disabled and `Qve` is false, the lookup returns the default with source `disabled` and does not open the file. If `Qve` is true, a key present in `cachedGrowthBookFeatures` (else `cachedFeatureFlags`) comes back with source `disk`. A missing key comes back with source `fallback`.

`readGlobalConfig` returns an empty object for `claude mcp serve` (`Mc`) and for a remote review session (`iH`). `claude --bare -p` is neither, so it uses the config file.

## What was run

Same isolation as the resume probe: seatbelt, temp `HOME` and `CLAUDE_CONFIG_DIR`, fake `ANTHROPIC_API_KEY`, loopback stub, `--bare -p`, `--resume`, `CLAUDE_CODE_ENTRYPOINT=sdk-ts`, model `claude-sonnet-4-5`. The transcript is the earlier synthetic file: 40 `Bash` results, `apiBlockIndex: 0` on the assistants. No account credential and no host other than localhost. Script: `/tmp/clowdy-idle-probe/diskprobe.py`. Worktree at the note: `52b6207a8f6671a291cf89b6261fc0122cec95df`. The binary was not rebuilt.

Five resumes, all exit 0, each a new process. The request had 83 messages and 40 tool results. `context_management.edits` was only `clear_thinking_20251015`.

| Case | Env | Flag file | Debug `tengu_polished_lagoon` |
| --- | --- | --- | --- |
| `open-on` | `DISABLE_TELEMETRY=1` and `CLAUDE_CODE_GB_DISK_CACHE_WHEN_TELEMETRY_OFF=1` | `tengu_jiggly_blossom: "on"` | `false(fallback)` |
| `open-off` | same | `"off"` | `false(fallback)` |
| `open-shadow` | same | `"shadow"` | `false(fallback)` |
| `closed-no-disk-env` | `DISABLE_TELEMETRY=1` only | `"on"` | `false(disabled)` |
| `closed-telemetry-default` | disk variable only | `"on"` | `false(fallback)` |

`tengu_polished_lagoon` was not in those five files, so `fallback` there means the lookup got past the `disabled` return and did not find the key. `disabled` on the fourth row is the early return. The fifth row leaves telemetry at `default`, so `qP()` is false, `Qve` is false, and GrowthBook is enabled; `fallback` on that row is the enabled client with no payload, not a disk hit. Debug on the open rows says `isTelemetryEnabled=false` and `[API REQUEST] /v1/messages source=sdk`. The flag file still held the seeded value after each run. The stub saw the fake key and no `Authorization` header.

Two more resumes used the open env and the same transcript. Both exited 0 and sent the same single thinking edit.

- `tengu_polished_lagoon: true` plus `tengu_jiggly_blossom: "on"`. Debug at `2026-12-01T14:41:52.287Z`: `flag=true(disk)`. The API request is at `14:41:52.305Z`. The stored resume user line is `2026-12-01T14:41:52.281Z`; the last old assistant is `2026-12-01T13:13:47.780Z`. The gap is 88.1 minutes. Session `6228e1f8-901a-4755-8bf8-6d67bd1b6d68`.
- `tengu_polished_lagoon: "on"` plus `tengu_jiggly_blossom: "on"`. Debug at `2026-12-01T14:48:06.493Z`: `flag=on(disk)`.

`flag=` in that line is `mn("tengu_polished_lagoon", false)`, not the jiggly flag. It is the same `mn` and the same config object. A boolean `true` and the string `"on"` both come back with source `disk`. `yqt` returns mode `on` when that lookup's value is the string `on` and the source is not `fallback`. This run did not print `yqt`'s own result. The request edit did not change between flag file `on`, `off`, and `shadow`.

`sYn` returns without an edit for several reasons (`mode_off`, no beta, model refusal, no idle plan, `Vjn` declining the first post-idle request, and others). The analytics for those returns are emitted only when `Wjn` is true, which requires `serverHasCleared` already. This process had no earlier applied clear, and `DISABLE_TELEMETRY=1` left the event logger uninitialized. The debug file does not say which return fired. A later attempt to log that return from a disposable copy of the executable failed: the embedded source is not what runs. See [planner instrumentation](planner-instrumentation.md).

## What this configuration is

`apps/daemon/src/providers/claude/index.ts` does not set `CLAUDE_CODE_GB_DISK_CACHE_WHEN_TELEMETRY_OFF`, `DISABLE_TELEMETRY`, `DO_NOT_TRACK`, or `DISABLE_GROWTHBOOK` on the Claude launch. The `DO_NOT_TRACK` and `DISABLE_TELEMETRY` pair in `apps/daemon/src/skills/briefback.ts` is the environment of the skills-cli download, not the agent process.

A signed-in session whose GrowthBook client is enabled resolves the flag from the remote payload when it has one. This probe did not receive a payload. The disk path above is the disabled-client path, opened by env that the daemon's Claude provider does not set. `--bare`, the fake key, the seatbelt, and the synthetic timestamps are the same kind of force as in the resume probe. The installed Claude 2.1.312 was not run, and the daemon ACP adapter was not in the process.
