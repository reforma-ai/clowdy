# CLO-1027 authenticated hosted runtime fixture

Separate disposable test: `apps/daemon/test/hosted-runtime-real.ts`. Baseline `9bd9a1e0d1d3d38fb54790723d04cde3fa881f83`, plus uncommitted runtime candidate. No existing fixture or benchmark changed.

## Observed result

Final run: exit 0, 1 test passed, 31 assertions, 3.74 seconds. Actual backend client authentication → relay → worker commands starts two Store-backed ordinary runs. Their captured execution identities feed the optional runtime through `toolsFor` and the existing `computer_js` tool. User approval decisions alone are mocked at `runs.approveSite`; origins are recorded and only the fixture origin is approved. No viewer selector UI is claimed.

Proved initial site denial; approved run-created tab with no viewer; actual shared observation, coordinate click, Unicode insertion plus Backspace, viewport screenshot; subsequent navigation on the held attachment; file endpoint rejection; redirect to an unapproved origin suppressed before page text publication. A separate manual tab is opened through the real authenticated worker HTTP endpoint, then its committed exact metadata is returned by the trusted fixture resolver. Adoption preserves its tab ID and original URL. A viewer attaches and detaches while the grant remains usable. A completed real screenshot is held, manual takeover occurs, and the pending tool rejects without any successful result. Further read refuses.

The fixture asserts actual renderer processes have Seccomp mode 2, NoNewPrivs 1 and no --no-sandbox argument. The repository is read-only, the container network is disabled and profiles/services are disposable. No Docker 1/2, live app, user window or live device was used.

## Image and command

The previous Chromium image lacked git needed by the ordinary run fixture; that first attempt failed before browser runtime admission. The image was extended only for disposable testing:

```Dockerfile
FROM clo1015-chromium-bun:latest
USER root
RUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*
USER node
```

Resulting `clo1027-runtime:latest` image ID: `sha256:ad7fac24ff4feaa9509ec2af8d16cad7a07e12e0f4992adb955e042548e42951`.

```sh
docker run --rm --init --name clo1027-runtime-real --network none \
  --cap-drop ALL --cap-add SYS_CHROOT --security-opt no-new-privileges \
  --security-opt seccomp=/tmp/clo1013-scratch/seccomp/playwright-seccomp.json --shm-size 256m \
  --mount type=bind,src=/Users/bionic/Clowdy/workspaces/clowdy/T8W2A27H/clowdy,dst=/repo,readonly \
  --workdir /repo/apps/daemon --env CLOWDY_HOSTED_BROWSER=/usr/bin/chromium-headless-shell \
  --entrypoint /usr/local/bin/bun clo1027-runtime:latest \
  test ./test/hosted-runtime-real.ts --timeout 60000
```

Checked file hashes at this run:

```text
e5c108acf4c6d72745503349d86af8936cf20f09db032f5671d7f48ba5dd17c1 apps/daemon/test/hosted-runtime-real.ts
f19549c69cbc2f8474a2ba9169b045d9930c4a0ee35cfc8a3ce607eeef478432 apps/daemon/src/browser/hostedRuntime.ts
2c44595cbfdd56f6a8b2dd2b54ef06a3ac039ffddfad5709a373642a5a509025 apps/daemon/src/browser/hosted.ts
```

Scoped Biome on the fixture passed. Integrated types, focused unit gates and independent review belong to the coordinator. Production provider remains disabled. CLO-1028 must supply real authenticated selected-session authority (generation, lifetime and live validator), not an agent string or URL/recency heuristic. This fixture's resolver is server-held test authority scoped to the execution whose manual tab was opened through the authenticated worker boundary.

After that real run, the held screenshot mock received the TypeScript-only `this: HostedTab` annotation and Biome formatting to satisfy integrated types. Current fixture hash: `b236790ce35924b0909e7c1d11b1d82d0256ad0dd9f5a5d1cab3f895e665cf39`; runtime behavior is unchanged. Coordinator owns a final real rerun if runtime source changes during review.

## Final frozen-source recheck

After review requested explicit selection-rotation coverage, the fixture adds a stale trusted validator that refuses before any attachAgent call, and a separate authenticated execution whose established grant is revoked by its selection lifetime abort while the execution itself remains active. The later adoption still preserves the existing same target and exercises detach/takeover. Reused unchanged page observations explicitly request full snapshots because the ordinary observer correctly returns a delta otherwise.

Final frozen runtime command above: exit 0, **1 passed, 41 assertions**, 3.83 seconds. Final fixture received only Biome formatting immediately afterward. Scoped Biome passed. Hashes:

```text
9ca20f14eb7231595d8f9854317a64635dbef04f82fd2f08def2f3014494d132 apps/daemon/test/hosted-runtime-real.ts
22a70912f2575f2e7977ee2a11b90c54c7eb4f1cbedb5c7a056554bcc4cd3514 apps/daemon/src/browser/hosted.ts
f19549c69cbc2f8474a2ba9169b045d9930c4a0ee35cfc8a3ce607eeef478432 apps/daemon/src/browser/hostedRuntime.ts
```
