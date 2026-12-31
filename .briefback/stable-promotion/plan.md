# Approve and publish Stable

**Feature task** CLO-1238
**Research** [Stable release promotion research](research/index.md)

An operator prepares one Stable release PR from a tested main revision. The PR is the release changeset and shows the target list, source revision and changelog. Its merge approves publication. A normal merge to main can only build preview artifacts or deploy Cloud Preview.

- The release changeset lives at `.clowdy/releases/<source SHA>.json`. Its creation commit has the pinned source as its only parent. It contains only the changeset and, for a new shell, the desktop version bump in the package manifest and lockfile. The publisher verifies that relationship and uses the changeset commit for desktop builds, preserving the selected code when main advances. Mobile uses the source revision for its existing build numbering. No release branch is written over.
- Desktop Stable uses the existing compatibility check. A new shell increments the latest published patch and carries its OTA bootstrap and Linux packages. An ordinary OTA release leaves the shell version untouched. Platform inputs are checked separately for Android and iOS and publication receipts are independent.
- Preview artifacts use main. Desktop Nightly keeps its existing shell requirement, and Linux Nightly can publish independently. This does not introduce a separate Nightly shell or a mobile OTA mechanism.
- Release workers use existing signing environments. The preparation workflow needs permission to create a branch and pull request.

## Prepare and approve a release (CLO-1241)

Implement the changeset, planning, and verification in `apps/desktop/scripts/stable-release.ts`, with focused contract tests. Add a manual **Prepare Stable release** workflow. Validate a selected revision against main and record the selection, changelog, and actual artifact decisions in the release PR.

## Publish approved targets (CLO-1239)

Make the existing desktop and mobile builders callable by the orchestrating Stable workflow. Retain independent platform checks, singleton release publication and current app feeds. Retry only failed jobs at the same revision. The coordinator owns desktop workflow integration. The mobile release agent owns the reusable mobile workflow and publication receipts in this chat.

## Build from main for preview (CLO-1240)

The preview release agent moves Cloud Preview and scheduled Desktop/Linux triggers to main in their existing workflows in this chat. Select the nightly mobile revision from main in the mobile stage. Check the Actions definitions for their trigger, immutable checkout and publication boundaries.

## Verification and delivery

Check Git history cases for an advancing main, the OTA and shell version decisions, and independent Android/iOS selection. Run actionlint and focused release tests. Review the integrated change independently. Commit verified changes on this chat branch. Connecting GitHub Actions and deploying is an integration step after the branch lands.

Local verification passed with 61 desktop release tests and 20 mobile release tests. The approval tests cover a later main commit, refusal of extra source edits, and refusal of a direct push of release metadata. Biome and diff whitespace checks passed for the changed paths. Actionlint 1.7.9 passed with the existing queue, timezone and xcode-27 runner syntax exceptions. Independent review caught the stale shell source, non-merge approval, missing renderer inputs, stable mobile switch reevaluation and partial-release changelog cases. Those findings were fixed before the final checks.

No release or deploy was dispatched. The repository currently disallows Actions pull request creation with its default token and has no configured CLOWDY_RELEASE_PR_TOKEN. Configure release preparation permission after integration before the first hosted release approval.
