# Retention for published artifacts

The release inventory showed 17 Desktop shells, six Stable Linux package releases and seven Nightly Linux package releases. The four moving records were ota, ota-dev, server-dev and mobile. Applying two-version retention to the numbered records would remove 24 release records and about 18.9 GB of attached files as observed. Git tags are separate and will be retained. Old direct artifact links are intentionally subject to retention.

The active desktop announcements named Stable 6506 and Nightly 6313. The independent Linux Nightly announcement also named 6313. Desktop only reads the archives named in the channel manifest. The Linux installer uses the versioned server release, with a shell-release fallback on eligible clients. Its Stable and Nightly anchors must remain available independently. Android currently publishes immutable versioned APKs, advances Clowdy-android.json, then retains ten APKs in the same release. The iOS receipt records uploads in App Store Connect and is not an APK.

GitHub release deletion without --cleanup-tag preserves the tag. Only a successful publisher will trigger cleanup. Validation, fixture tests and any hosted dry-run use a read-only path and do not delete live artifacts.
