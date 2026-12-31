# Reuse shell artifacts and publish Stable OTA

**Feature task** CLO-1242
**Research** [Shell package reuse and Stable OTA](research/index.md)

The prepared bootstrap should finish in parallel with the installers and platform tests. After the native release succeeds, a separate job sends the exact signed shell bootstrap to Stable OTA. A shell-required bundle must pass the existing compatibility gate before updating the feed.

## Prepare the bootstrap in parallel (CLO-1244)

Move the unsigned Linux, daemon and renderer build in `.github/workflows/release-shell.yml` into a Linux job alongside packaging and tests. Keep the unsigned artifact in the run for three days. The existing publication job can only sign and publish after every packaging and test job succeeds. An isolated Windows test retry should reuse both installer artifacts and the unsigned bootstrap.

## Publish the same signed bundle to OTA (CLO-1243)

Download the signed archive and Linux packages from the newly published shell. Run the publisher from the approving workflow revision, using the selected commit for the shell version, protocol, tag and artifact identity. Validate the OTA announcement and server assets. A newer OTA announcement stays current while the pinned Linux archives are mirrored. The OTA job can retry independently after successful native publication.

## Reuse the web build across Linux architectures (CLO-1247)

Build the server web files together for x64 and arm64 in the OTA bundler. Keep the platform runtimes, release manifests and validation for each archive. The Linux packaging agent in this chat owns the batch implementation. Verify the single-target caller and compare the web content in both batch packages.

## Verification and delivery

Verify the workflow definitions, shell commands, retry dependencies, artifact paths and the existing signed bundle verification tests. Review the integrated changes independently. Sync the verified commit on the chat branch. The workflows remain untriggered during local verification.

The Linux packaging stage is in `4e7e68573`. A real signed batch used one Vite build for both targets, versus two before the change. All 1,907 web files matched across x64, arm64 and the standalone x64 CLI package. Both signed archives passed metadata and ELF validation. The batch cleaned its temporary output after an injected failure.

Local verification passed with 69 desktop release tests and 23 daemon package and update tests. Actionlint passed with the existing queue syntax exception. Local Bash checks exercised the job dependencies, missing assets, wrong source tags, signed announcement identity and retention of a newer OTA while mirroring a previously approved shell.

Independent review confirmed the retry graph and found the need to validate an existing server tag before publication, complete Linux mirrors even when a newer OTA has shipped, and use the workflow revision for publishing older pinned sources. These cases are covered by the final design and checks. No live workflow was started.
