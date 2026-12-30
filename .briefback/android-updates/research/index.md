# Android update research

Task `CLO-1197`.

- `release-shell.yml` publishes signed Android APKs with the stable desktop GitHub Release when Android publication is enabled. The repository is public. Each APK is built with the desktop version and a monotonically increasing Android version code from the workflow run number. A developer-installed debug build may use a different signing key.
- The Capacitor Android APK has bundled web assets. Android checks on-device application ID, signing certificate and version when an APK is installed over an existing app. The platform installer handles the permission and user confirmation flow.
- `AboutPage` has an Updates section for desktop and daemon versions. `mobileHooks.ts` supplies native capabilities to the shared UI. The Android app already includes OkHttp and a narrow set of FileProvider roots that can be extended with an update-only cache path.
- The selected flow checks stable releases, downloads the APK from Clowdy, and opens Android's installer. GitHub's public latest-release download URL can serve metadata without asking users for a GitHub account. A latest release without Android assets offers no APK until Android publication is enabled for another release.
- There was no attached Android device during research. Focused native builds and a rendered Settings fixture are available locally.

Sources checked 2026-12-30: [Android update eligibility](https://developer.android.com/google/play/app-updates), [Android install-source permission](https://developer.android.com/reference/android/content/pm/PackageManager#canRequestPackageInstalls()), [Android package installer](https://developer.android.com/reference/android/content/pm/PackageInstaller).
