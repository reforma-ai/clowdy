# Mobile Nightly research

Task `CLO-1209`.

- `.github/workflows/release-dev.yml` builds desktop Nightly at 06:00 America/Montevideo and checks out `next`. The mobile release workflow currently builds `main` and publishes its Android feed to `mobile`.
- Stable Android and iOS both use `app.clowdy.mobile` and register the `clowdy` URL scheme. Distinct package IDs and URL schemes let both builds coexist. Mobile sign-in uses device-grant polling when the browser returns, independent of the URL scheme.
- The Android updater downloads from a fixed GitHub tag and checks the package and signing certificate. The iOS workflow explicitly checks the selected provisioning profile against the app ID. Nightly needs a different release tag and matching Nightly signing assets.
- The Git flow allows `next` to fast-forward to a merge on `main` with the old `next` tip as a second parent. A first-parent count can go backwards across that fast-forward. Total reachable commits are monotonic when history is preserved and can label Nightly releases.
- There is no `mobile-release` or `mobile-nightly-release` environment configured in GitHub yet. No Android device is attached locally.

References checked 2026-12-30: [Android application ID](https://developer.android.com/build/configure-app-module), [Xcode bundle settings](https://developer.apple.com/documentation/xcode/build-settings-reference), [Desktop Nightly workflow](../../../.github/workflows/release-dev.yml).
