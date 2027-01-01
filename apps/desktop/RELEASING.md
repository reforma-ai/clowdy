# Setting up releases

What the repository owner sets up once so that GitHub builds Clowdy's installers, publishes OTA bundles, and installed apps update themselves. How the pipeline works is in [AGENTS.md → Releases](AGENTS.md#releases); this page only covers what to configure, where, and in which order.

Everything here lives in the repository settings on GitHub (`reforma-ai/clowdy` → **Settings**). Nothing goes into `.env` files or the code.

| Name | Kind | Needed for | When |
| --- | --- | --- | --- |
| `CLOWDY_OTA_SIGNING_KEY` | Environment secret | Signing OTA bundles | Before the first shell release |
| `CLOWDY_OTA_PUBLIC_KEY` | Repository variable | Baked into every shell, which checks bundles with it | Before the first shell release |
| `CSC_LINK` | Environment secret | Signing the macOS app | Once the Apple account is verified |
| `CSC_KEY_PASSWORD` | Environment secret | Opening `CSC_LINK` | Same |
| `APPLE_API_KEY` | Environment secret | Notarizing the macOS app | Same |
| `APPLE_API_KEY_ID` | Environment secret | Same | Same |
| `APPLE_API_ISSUER` | Environment secret | Same | Same |
| `APPLE_TEAM_ID` | Repository variable | Checking that the certificate and the signed app belong to your team | Same |

## The environment

The secrets are not repository secrets, which every branch and every pull request run can read. They live in the environment `desktop-release` (**Settings → Environments → New environment**), whose **Deployment branches and tags** is set to **Selected branches and tags** with the rules `main` and `next`. Only a job that declares `environment: desktop-release` reads them; GitHub refuses that job on any other branch. Add them under the environment's **Environment secrets → Add environment secret**.

The variables are not secret and stay repository variables: **Settings → Secrets and variables → Actions → Variables → New repository variable**. The workflows' own GitHub token needs nothing: they ask for write access themselves where they publish.

A secret can only be written, never read back, and `gh secret set` replaces one that exists. A placeholder you set earlier is overwritten by setting the name again; the list (`gh secret list --repo reforma-ai/clowdy --env desktop-release`) shows only names and dates, so it cannot tell a placeholder from a real value. The workflow can: see step 6.

## 1. Create the OTA key

Do this before the first shell release. A shell carries the public key it was built with. Release builds require it, and publication requires a matching private key.

In any folder outside the repository:

```sh
bun -e "const { generateKeyPairSync } = require('node:crypto'); const { writeFileSync } = require('node:fs'); const k = generateKeyPairSync('ed25519'); writeFileSync('ota-private.pem', k.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 }); writeFileSync('ota-public.pem', k.publicKey.export({ type: 'spki', format: 'pem' }));"
```

Put the files into GitHub, either with `gh`:

```sh
gh secret set CLOWDY_OTA_SIGNING_KEY --repo reforma-ai/clowdy --env desktop-release < ota-private.pem
gh variable set CLOWDY_OTA_PUBLIC_KEY --repo reforma-ai/clowdy < ota-public.pem
```

or by hand: paste the whole of `ota-private.pem`, `BEGIN` and `END` lines included, as the environment secret `CLOWDY_OTA_SIGNING_KEY`, and `ota-public.pem` as the repository variable `CLOWDY_OTA_PUBLIC_KEY`.

Then move `ota-private.pem` into your password manager and delete the file. The key never changes casually: shells trust only the key they were built with, so a lost or replaced key means no OTA bundles until a shell built with the new key is out.

## 2. Check that Actions may run

**Settings → Actions → General → Actions permissions** must allow the workflows. The default, "Allow all actions and reusable workflows", works. If you restrict it to selected actions, allow the GitHub-owned ones and `oven-sh/setup-bun@*`.

## 3. Prepare a Stable release

**Prepare Stable release** runs automatically on `main` whenever **Release Nightly desktop and Linux** or **Release Stable** succeeds, and maintains one rolling PR on `stable-release/pending` for the latest successful Desktop Nightly. While a **Release Stable** run is in progress, automatic preparation skips so no duplicate PR opens prematurely. Once **Release Stable** succeeds, it refreshes the rolling PR (or closes stale release PRs when no unpublished changes remain).

You can still run **Actions → Prepare Stable release → Run workflow** on `main` manually. Leave **revision** empty for the latest successful Desktop Nightly or enter the full SHA of another tested `main` commit (the next automatic run updates the same rolling PR once a newer Nightly succeeds). Open the rolling PR, review its targets, then merge it with a merge commit. The PR pins the release even if a later feature lands on `main` while it is open. If the tested revision predates a newly published shell, test a newer revision before preparing the next Stable release. Stable publishes and deploys `cloud.clowdy.app` only when the release changeset reaches `main` through a merge.

For the preparation workflow to open a PR, allow GitHub Actions to create PRs in the repository's Actions settings. Alternatively supply a repository secret named `CLOWDY_RELEASE_PR_TOKEN` with access to create a branch and open a PR. Existing release environments continue to supply artifact signing credentials.

The planner compares shell inputs with the latest published shell. For a change to Electron, preload, native code or another shell input, the PR proposes the next patch in `apps/desktop/package.json`. Compatible changes keep that version and publish OTA. The PR lists Mobile Web OTA independently from Android shell and iOS shell releases. Mobile web changes publish to `mobile-ota`, while native input changes select shell builds separately. The planner compares native inputs with each published platform receipt and includes a patch bump in `apps/mobile/package.json` when required. A shared mobile shell version bump rebuilds every enabled platform so both meet the new OTA minimum. See [Mobile releases](../mobile/RELEASING.md). Use **Re-run failed jobs** on **Release Stable** to retry the same approval while the three-day build artifacts are available. GitHub reuses successful jobs. For a source or test fix, prepare a new Stable release from the fixed revision.

The shell run starts unsigned bootstrap preparation alongside native packaging and tests. The publication job uses all three artifacts and runs after both platform tests pass. It signs and verifies the bootstrap before making the installers public. Keep each `v<version>` release's `manifest.json` and bundle archive so that shell has its own fallback. A separate job then publishes the same signed bundle to Stable OTA. If the OTA publication fails, retry that job from the same approval.

The installer contains the native shell, Bun and ripgrep. On first launch it downloads the newest signed compatible bundle available from the OTA feed or the bundle attached to its shell release. It needs a network connection for that first download; a verified installed bundle can start offline on later launches. Without a usable bundle, Clowdy offers Retry or Quit.

Without working Apple secrets the `macos` job warns "Unsigned macOS build" and signs the apps ad hoc. They run, but they cannot update themselves: they show a Download button that opens the latest release instead. Windows builds are unsigned either way; they update, and SmartScreen names no publisher.

## 4. OTA bundles from then on

When a Stable release approves a compatible desktop or Linux change, **Release Stable OTA** builds the pinned bundle and publishes `bundle-<number>.tar.gz` and `manifest.json` to the prerelease tagged `ota`. The OTA prerelease keeps the current and previous desktop archives available. GitHub Latest identifies the newest shell release.

Each published bundle also has Linux x64 and arm64 server archives and a signed `server-manifest-<number>.json`. The shell release holds the bootstrap copies. Stable OTA also publishes those exact assets to `server-<number>`, which is the location used by saved Linux installers and version-pinned installs. The publisher uploads the Linux assets before it announces the OTA bundle. Desktop cleanup keeps the Linux mirrors associated with retained Stable OTA bundles. The existing OTA signing key signs the server manifest, and the build runs before the private key is supplied.

A run that publishes nothing says why in a notice at the top of its summary:

| Notice starts with | What to do |
| --- | --- |
| `CLOWDY_OTA_SIGNING_KEY is not set`, `CLOWDY_OTA_PUBLIC_KEY is not set` | Step 1 |
| `No shell is released yet` | Step 3 |
| `Shell <version> is not released yet` | The shell has to publish before Stable OTA can announce its bundle |
| `The shell changed since v<version>` | Prepare a Stable release that includes the proposed shell version; the installer release carries the bundle |
| `There is no tag v<version>` | The version in `apps/desktop/package.json` was never released: raise it above the newest release |
| `Bundle <number> is out already` | Nothing |

## 5. Open the repository

While the repository is private, installed apps cannot read its releases, so nothing updates. Download installers by hand from **Releases** while signed in. On Windows, `Clowdy-Setup.exe` downloads its package from the release too, so put the matching `clowdy-<version>-<arch>.nsis.7z` next to it before you run it.

When the code is ready to be seen: **Settings → General → Danger Zone → Change repository visibility → Public**. From then on the apps check at launch and hourly, and from **Clowdy → Check for Updates…**.

## 6. Turn on Apple signing

Once the Apple Developer account is verified:

1. **Developer ID certificate.** In Keychain Access choose **Certificate Assistant → Request a Certificate From a Certificate Authority** and save the request to disk. On [developer.apple.com](https://developer.apple.com/account/resources/certificates/list) add a certificate of type **Developer ID Application** with that request, download it, and open it so it lands in your login keychain.
2. **`CSC_LINK` and `CSC_KEY_PASSWORD`.** In Keychain Access → **My Certificates**, right-click "Developer ID Application: …" (it must show its private key under it) → **Export** → `.p12`, with a password. Then set them; without a value, `gh secret set` asks for it:

   ```sh
   base64 -i developer-id.p12 | gh secret set CSC_LINK --repo reforma-ai/clowdy --env desktop-release
   gh secret set CSC_KEY_PASSWORD --repo reforma-ai/clowdy --env desktop-release
   ```

3. **`APPLE_API_KEY`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`.** In [App Store Connect](https://appstoreconnect.apple.com/access/integrations/api) → **Users and Access → Integrations → App Store Connect API → Team Keys**, add a key with **Developer** access and download `AuthKey_<id>.p8` (Apple lets you download it once). The key's ID in the table is `APPLE_API_KEY_ID`, and the Issuer ID above the table is `APPLE_API_ISSUER`:

   ```sh
   base64 -i AuthKey_<id>.p8 | gh secret set APPLE_API_KEY --repo reforma-ai/clowdy --env desktop-release
   gh secret set APPLE_API_KEY_ID --repo reforma-ai/clowdy --env desktop-release
   gh secret set APPLE_API_ISSUER --repo reforma-ai/clowdy --env desktop-release
   ```

4. **`APPLE_TEAM_ID`.** Your Team ID is under **Membership details** on [developer.apple.com](https://developer.apple.com/account) and in the parentheses of the certificate's name. It is a variable, not a secret:

   ```sh
   gh variable set APPLE_TEAM_ID --repo reforma-ai/clowdy --body <team id>
   ```

5. **Check the Apple key before the run.** A bad certificate costs nothing: the `macos` job's "Check the signing certificate" step decodes `CSC_LINK`, opens it with `CSC_KEY_PASSWORD`, and when that fails warns "Unsigned macOS build" and builds ad hoc. A certificate that opens but is not a Developer ID Application one of the team in `APPLE_TEAM_ID` fails the run there instead. A bad App Store Connect key is not checked first: it fails the run after the build, at "Write the App Store Connect key" or "Package, sign, and notarize". Ask Apple with the same three values before you start:

   ```sh
   xcrun notarytool history --key AuthKey_<id>.p8 --key-id <key id> --issuer <issuer id>
   ```

   It lists past submissions (an empty list is fine) or says the credentials are refused.
6. Release a new shell version (step 3). The `macos` job no longer warns, and its "Verify signatures, notarization, and fuses" step checks the notarization and the team. People on an ad-hoc build install the signed one by hand once; it updates itself from then on.

## 7. Install from a terminal

`scripts/install.sh` (macOS) and `scripts/install.ps1` (Windows) install the newest release for someone who pastes one line:

```sh
curl -fsSL https://reforma-ai.github.io/clowdy/install.sh | bash
```

```powershell
irm https://reforma-ai.github.io/clowdy/install.ps1 | iex
```

The macOS script downloads the zip for the computer's processor, checks its SHA-512 against `latest-mac.yml`, checks the app's signature, and puts `Clowdy.app` in `/Applications` (`~/Applications` when that is not writable), with no `sudo`. It stops when Clowdy is running. The Windows script checks `Clowdy-Setup.exe` against `latest.yml` and runs it; the installer then downloads the package of that computer from the release, as it always does. The app updates itself afterwards, so a person runs a script once.

GitHub Pages serves them: `.github/workflows/pages.yml` publishes both files whenever a push to `main` changes them, or by hand from **Actions → Publish install scripts → Run workflow**. Turn Pages on once, before the first run: **Settings → Pages → Build and deployment → Source: GitHub Actions** (a run that finds it off fails, and the manual run repeats it). A custom domain (**Settings → Pages → Custom domain**, with a `CNAME` record at the DNS provider) turns the same files into `https://<domain>/install.sh`, and the old address redirects to it, so a line written in a README keeps working. The raw file works without Pages too: `https://raw.githubusercontent.com/reforma-ai/clowdy/main/scripts/install.sh`. Nothing in the scripts changes with a release: they read the newest release's feed, so they are not published again for one. They work once the repository is public ([step 5](#5-open-the-repository)); a build that is not signed and notarized installs too, but cannot update itself.

Settings, as environment variables, all optional: `CLOWDY_VERSION` (install that version, for example `0.1.2`), `CLOWDY_SILENT` (Windows: run the installer without its window), `CLOWDY_INSTALL_DIR` and `CLOWDY_NO_OPEN` (macOS: the folder to install into, and do not start the app), `CLOWDY_REPO` (another repository), and `CLOWDY_RELEASE_URL` (a folder that holds the feed and the files, in place of the release).

To try the macOS script without a public repository, download `latest-mac.yml` and the zip of a release into an empty folder, serve it (`python3 -m http.server 8000 --bind 127.0.0.1` there), and run `CLOWDY_RELEASE_URL=http://127.0.0.1:8000 CLOWDY_INSTALL_DIR=/tmp/clowdy-try CLOWDY_NO_OPEN=1 bash scripts/install.sh`. On Windows, `CLOWDY_RELEASE_URL` replaces only the download of the installer: it fetches its package from the release itself.

## Check that it works

- **Signed macOS build:** the run's `macos` job shows no "Unsigned macOS build" warning. On a downloaded DMG, `spctl -a -t open --context context:primary-signature -vv Clowdy-arm64.dmg` says `accepted` with `source=Notarized Developer ID`, and `xcrun stapler validate Clowdy-arm64.dmg` says the ticket is valid. After copying the app to `/Applications`, `spctl -a -t exec -vv /Applications/Clowdy.app` says the same.
- **Shell update:** install an older release into `/Applications` and start it. Soon after its window opens, a signed build asks "Clowdy x.y.z is ready to install"; an ad-hoc build says "Clowdy x.y.z is available" and offers Download.
- **OTA update:** after a bundle is published, **Clowdy → Check for Updates…** asks "Clowdy is ready to update" with Restart and Later. Unasked, an "Update ready" card with Restart and View changelog appears below the Chats list once no agent run is in progress, and **Settings → About** has the same button at any time.
- **Install script:** on a computer that has no Clowdy, the line of step 7 installs it, and `codesign --verify --deep --strict /Applications/Clowdy.app` passes. Run it again with Clowdy open and it stops with "Clowdy is running".
- **Without GitHub:** `bun scripts/ota-local.ts` in `apps/desktop` serves a test bundle to a development run ([AGENTS.md → Releases](AGENTS.md#releases), "Trying OTA locally").


## Release retention

A successful Stable desktop release cleans older shell releases and Stable
OTA assets. A successful Nightly publication cleans older Nightly desktop and
Linux assets. Mobile publishers handle their own retention. Android prunes its APKs after advancing discovery, and `mobile-ota` and `mobile-ota-dev` each keep the current and one previous ZIP. Desktop retention never changes these mobile feeds.
The policy keeps the announced version, the previous available version and any
Linux mirrors required by retained Stable OTA archives. It preserves the Git
tags, the moving release feeds and assets still being published. Saved links or
pinned installs for older archived versions can expire.

## Nightly publication

The app shows this channel as **Nightly**. Its ID, workflow and assets keep the name `dev`.

**Release Nightly desktop and Linux** runs on each push to `main` and by manual dispatch on
`main`. Both releases use the triggering revision, and unchanged release inputs
can reuse the last published build. Desktop Nightly uses the compatible published shell and
Linux Nightly publishes independently. **Release Nightly mobile** separately publishes changed web bundles to `mobile-ota-dev`, without building native mobile shells. It reuses the Dev OTA keys in `desktop-release`. Stable mobile web bundles use `mobile-ota` and the Stable keys. Both channels run inside the unified `app.clowdy.mobile` shell. Cloud (`cloud.clowdy.app`) deploys on approved Stable releases.

Configure the `desktop-release` environment to allow the default branch for the
push and manual jobs. Set variable
`CLOWDY_DEV_OTA_PUBLIC_KEY` to the dedicated Ed25519 SPKI PEM public key and secret
`CLOWDY_DEV_OTA_SIGNING_KEY` to its PKCS#8 PEM private key. Keep these distinct from
the Stable keys. The public key must also be available as a repository variable
for the regular shell workflow, whose build jobs receive it as an optional input.
The signing secret is mapped only into the separate signing step; dependency
installation and archive builds receive no signing key. The publish step receives
the public key and a contents-write GitHub token, without the signing key.

Dev publishes the desktop moving manifest to `ota-dev` and immutable Linux x64 and arm64
archives and their signed manifest to `server-dev-<version>`. Release source JSON
includes `channel: "dev"`; omission means Stable. Verification checks the embedded
repository, public keys, channel, protocol, version and ELF architecture. These are
prereleases and never Latest. Existing Stable assets and manifests are untouched.
The independent `server-dev/manifest.json` announcement reuses the signed bundle
manifest format; server consumers read version and protocol, then verify the
server-specific manifest and Linux archives from `server-dev-<version>`. It advances
only after all immutable Linux assets are uploaded or verified, even if the desktop
shell gate skips OTA. The current announcement is verified with the Dev key;
equal or newer versions are retained, and equal-version protocol conflicts fail.
A missing announcement requires retry, even with complete immutable assets.
After successful publication, the retention step keeps the active and previous
version for each Nightly feed. Release retries accept byte-identical existing assets
and complete interrupted uploads.

While the shell gate skips OTA, `ota-dev` keeps its last bundle. A Nightly app that gets a newer
shell takes the bundle of that shell's own release, checked with the Stable key, and returns to
`ota-dev` once a newer compatible bundle is there.

The packages of each channel also carry the public key of the other one, as
`otherPublicKey` in the release source, so a server can follow the channel its
owner chose for their account. Dev reads that key from `CLOWDY_OTA_PUBLIC_KEY`
(`CLOWDY_STABLE_OTA_PUBLIC_KEY` in the workflow) and Stable from
`CLOWDY_DEV_OTA_PUBLIC_KEY`. A package built without it stays on its own channel.
After rotating a key, publish both channels: a server that changes channel needs a
package with the new key.

The Linux server tab in Cloud & Devices uses the desktop's release channel for
new installations: `install.sh`, with `--channel dev` for Nightly. GitHub Pages
publishes the script with the repository's Dev public key embedded, and the run
fails when the key is not set. Run the Pages workflow once after rotating the key.
Pages also serves `install-dev.sh`, the address older apps show. A change of the
script has to be on Pages (a push to `main`) before an app that relies on it.
The Dev installer needs Python 3 and OpenSSL with Ed25519 support, and verifies
the announcement, the per-version manifest and the archive before running a fresh
install. Pairing is independent of the release channel.

Future signed Stable and Dev bundles both use `git rev-list --count HEAD`, counting
all reachable commits with a shallow-clone refusal. Do not rewrite older releases.
The desktop gate still requires a published shell at least as new as minShell,
a tag for that shell, unchanged shell-owned files, unchanged Bun version, protocol
version and native addon headers, and a bundle version above the feed manifest.
An incompatible desktop change can publish Linux packages alone. A regular shell
release must ship the channel selector and Dev key before users can consume Dev
OTA. Channel switching and host discovery require the other plan stages; returning
to Stable must preserve the running bundle/database version floor.

Local validation: `bun apps/desktop/scripts/publish-ota.ts --dry-run <temporary-dir>`
builds OTA and both Linux archives, then generates throwaway signing keys and
verifies them without publishing. Never supply a production signing key to a build.
