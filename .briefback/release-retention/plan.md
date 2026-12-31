# Keep two published versions per channel

**Feature task** CLO-1252
**Research** [Retention for published artifacts](research/index.md)

Automatically remove superseded versions only after a successful publication. Keep the current and previous versions and every asset required by those announcements. Preserve Git tags, moving release records, drafts, unrelated artifacts and versions newer than the current announcement. Existing hosted releases will first be cleaned when the updated release workflows publish successfully.

## Desktop and Linux policy (CLO-1254)

Add a dry-run release retention command and tests in the desktop release scripts. Verify signatures of live announcements before planning. Use GitHub Latest as the shell anchor, Stable OTA for the Stable archives and Linux server bundles, and separate Nightly desktop and Linux anchors. Protect active assets and keep an available previous Linux archive. Retained Stable OTA archives protect the Linux releases they require. Delete only matched published release records and eligible managed assets.

## Android APKs (CLO-1255)

The mobile release agent updates the existing per-channel APK pruning and mobile release guidance. Verify it retains the newly announced APK and its previous available version. Leave TestFlight receipts and other release attachments available.

## Release workflow integration (CLO-1253)

After successful Stable Desktop publication, run the Stable cleanup from protected workflow code. After a successful Nightly publication, run Nightly cleanup using the same runner and channel. A failure to publish must leave old versions available. Coordinate the command contract with the desktop policy and review the workflow step conditions and API write scope.

## Verification and delivery

Run targeted retention and publication tests, a GitHub read-only preview and static workflow validation. Review the integrated cleanup independently for active references and ambiguous or partial releases. Commit to the current chat branch only. Hosted cleanup and changes to remote releases are outside this verification.

## Local verification

The current code's read-only GitHub preview identified 19 superseded Stable release records and eight OTA archives, plus five superseded Nightly release records and one OTA archive. It authenticated the current announcements and verified the current and previous server packages before planning. A local apply attempt was rejected before contacting GitHub.

The focused checks passed with 61 desktop release tests and 23 Android release tests. Actionlint passed with the known queue syntax exception. Independent review identified ambiguous attachment ownership, missing signed validation and zero-padded aliases. The final planner binds server assets to their version, binds shell attachments to their signed bootstrap, and preserves unrelated files, active fallbacks and future uploads.
