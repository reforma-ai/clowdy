# Shell package reuse and Stable OTA

CLO-1242 covers one signed bundle published both as a shell bootstrap and through Stable OTA, and a shorter retry path for failed shell tests. The old shell critical path started the roughly eight-minute Linux bootstrap build after both native release test jobs finished. It already contains the same renderer, daemon and versioned Linux packages that the OTA publisher accepts.

GitHub run 52418358194 successfully packaged both installers but failed the Windows POSIX-mode test. Run 50685668012 likewise packaged both and failed Windows tests with macOS expectations. Run 52183113280 failed browser proxy teardown on both test platforms. The fixes 0b2348417, 2b8fb54f7 and 5763470ad are present. The latest shell release 52877875283 passed on both platforms. GitHub's re-run of failed jobs uses the original commit and successful job outputs during artifact retention.

The hosted Linux installer at `scripts/install.sh` resolves equal shell and OTA versions through `server-<bundle>`. An install pinned by numeric version also reads that tag. A local mocked invocation confirmed that a shell-only upload fails both cases. Keep the same signed server assets available at both release tags. The existing Stable publisher uploads the versioned server archives and their manifest before advancing the OTA manifest.
