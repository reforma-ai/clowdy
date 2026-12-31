# Mobile setup checklist: Firebase, TestFlight and push keys

Everything that only the account owner can do for Android push, the iPhone and iPad release, and iPhone push. Do the parts in this order. Part 1 is enough for Android push.

Keep all downloaded files in `~/Downloads` under the names given here. Never commit them or paste them into a chat. The only exception is `google-services.json`, whose contents [Google treats as public](https://firebase.google.com/docs/projects/learn-more).

| File | What for | Secret |
| --- | --- | --- |
| `google-services.json` | Android app, to receive pushes | No |
| `clowdy-fcm.json` | Server, to send pushes to Android | Yes |
| `clowdy-ios.p12` and its password | Signing the iPhone and iPad app | Yes |
| `clowdy-ios.mobileprovision` | Signing the iPhone and iPad app | Yes |
| `clowdy-testflight.p8`, Key ID, Issuer ID | Uploading to TestFlight | Yes |
| `clowdy-apns.p8`, Key ID | Server, to send pushes to iPhone and iPad | Yes |

Already done: the Android signing key, the `mobile-release` GitHub environment and the `APPLE_TEAM_ID` variable.

## 1. Firebase, for Android push

### Project and apps

- [ ] In the [Firebase console](https://console.firebase.google.com), create a project named `Clowdy`. Skip Gemini and Google Analytics.
- [ ] On the project overview, choose **Add app → Android**. Package name `app.clowdy.mobile`, nickname `Clowdy`, then **Register app**. Skip the remaining SDK steps.
- [ ] Add a second Android app: `app.clowdy.mobile.nightly`, nickname `Clowdy Nightly`.
- Do not add an iOS app. The server sends to iPhone and iPad directly through Apple, with the push key from part 2.
- [ ] After adding the second app, download `google-services.json` from **Project settings → General → Your apps**.
- [ ] Check that the file names both apps. This must print two lines:

  ```bash
  grep -o '"package_name": *"[^"]*"' ~/Downloads/google-services.json | sort -u
  ```

- [ ] In **Project settings → Cloud Messaging**, check that **Firebase Cloud Messaging API (V1)** is enabled.

[Firebase setup for Android](https://firebase.google.com/docs/android/setup)

### Key for the server

Use a separate account that can only work with Cloud Messaging. The key from Firebase's own **Service accounts** tab can do much more.

- [ ] In [Google Cloud → IAM & Admin → Service Accounts](https://console.cloud.google.com/iam-admin/serviceaccounts), select the same project and choose **Create service account**. Name it `clowdy-push`, then **Create and continue**.
- [ ] Add the role **Firebase Cloud Messaging API Admin**, then **Continue → Done**.
- [ ] Open the account, then **Keys → Add key → Create new key → JSON → Create**. Rename the file to `clowdy-fcm.json`. It can be downloaded only once.

If Google refuses to create the key, the organization blocks it with the `iam.disableServiceAccountKeyCreation` policy. [Google turns it on by default](https://docs.cloud.google.com/iam/docs/keys-create-delete) for organizations made since May 3, 2024. Allow it for this project, or create the Firebase project from a Google account outside the organization.

### Give the app its file

- [ ] Run on the Mac:

  ```bash
  base64 -i ~/Downloads/google-services.json | gh variable set GOOGLE_SERVICES_JSON --repo reforma-ai/clowdy
  ```

It is a repository variable because the unsigned build job has no access to the release secrets, and the contents are not secret.

## 2. Apple, for TestFlight and iPhone push

One build serves iPhone and iPad. These steps need the **Account Holder** or **Admin** role.

### App and push capability

- [ ] In [Identifiers](https://developer.apple.com/account/resources/identifiers/list), open `app.clowdy.mobile`. If it is missing, choose **+ → App IDs → App**, description `Clowdy`, Bundle ID **Explicit**, `app.clowdy.mobile`.
- [ ] Turn on **Push Notifications** there and save. Do this before making the profile: [changing an App ID later makes its profiles invalid](https://developer.apple.com/help/account/identifiers/enable-app-capabilities/).
- [ ] In [App Store Connect → Apps](https://appstoreconnect.apple.com/apps), find the app with this Bundle ID. If it is missing, choose **+ → New App**: platform **iOS**, name `Clowdy`, language **English**, SKU `clowdy-mobile`. If Apple asks to accept an agreement, the Account Holder does it under **Business**.

### Certificate and profile

- [ ] In Xcode, open **Settings → Accounts → the team → Manage Certificates**. Use a valid **Apple Distribution** certificate that has its private key, or create one with **+ → Apple Distribution**.
- [ ] Right-click it, choose **Export Certificate**, set a password and save it as `clowdy-ios.p12`.
- [ ] In [Profiles](https://developer.apple.com/account/resources/profiles/list), choose **+ → Distribution → App Store Connect**, then `app.clowdy.mobile` and the same certificate. **Generate**, **Download**, and rename the file to `clowdy-ios.mobileprovision`.

### Upload key

- [ ] In App Store Connect, open **Users and Access → Integrations → App Store Connect API → Team Keys**. Create the key `Clowdy TestFlight` with the **Developer** role.
- [ ] Download it as `clowdy-testflight.p8`. It can be downloaded only once. Note its **Key ID** and the **Issuer ID** of the page.

### Push key

This is a different key from the upload key.

- [ ] In [Keys](https://developer.apple.com/account/resources/authkeys/list), choose **+**, name it `Clowdy Push` and select **Apple Push Notifications service**.
- [ ] Choose **Configure**. Pick the environment that includes production (both, when offered) and **Team Scoped**, so the key also covers Nightly.
- [ ] Confirm and download it as `clowdy-apns.p8`. It can be downloaded only once. Note its **Key ID**.

[Creating a key](https://developer.apple.com/help/account/keys/create-a-private-key/)

### Give GitHub the signing files

- [ ] Run on the Mac. The last three commands ask for the `.p12` password, then the Key ID and the Issuer ID of the **upload** key.

  ```bash
  (
    set -euo pipefail
    cd "$HOME/Downloads"
    test -s clowdy-ios.p12
    test -s clowdy-ios.mobileprovision
    test -s clowdy-testflight.p8

    base64 -i clowdy-ios.p12 | gh secret set IOS_DISTRIBUTION_CERTIFICATE --repo reforma-ai/clowdy --env mobile-release
    base64 -i clowdy-ios.mobileprovision | gh secret set IOS_PROVISIONING_PROFILE --repo reforma-ai/clowdy --env mobile-release
    base64 -i clowdy-testflight.p8 | gh secret set APPLE_API_KEY --repo reforma-ai/clowdy --env mobile-release
    gh secret set IOS_DISTRIBUTION_PASSWORD --repo reforma-ai/clowdy --env mobile-release
    gh secret set APPLE_API_KEY_ID --repo reforma-ai/clowdy --env mobile-release
    gh secret set APPLE_API_ISSUER --repo reforma-ai/clowdy --env mobile-release
  )
  ```

## 3. After that

Tell the agent which part is ready. It then:

- [ ] Puts `clowdy-fcm.json`, and later `clowdy-apns.p8` with its Key ID, on `cloud.clowdy.app` with your approval. The variables are in [the plan](plan.md#server-keys). A wrong key stops the server at startup, so this happens together with the server update.
- [ ] Sets `CLOWDY_TESTFLIGHT_RELEASE` to `true` and runs **Release mobile** from `main`.
- [ ] Checks a real push on an Android phone with the app closed.

You then add yourself in **App Store Connect → Clowdy → TestFlight → Internal Testing**, once Apple has processed the build. [Adding internal testers](https://developer.apple.com/help/app-store-connect/test-a-beta-version/add-internal-testers/)

Keep a backup of the secret files in a password manager, then delete them from Downloads.

## Later: Clowdy Nightly on iPhone

Optional. Nightly needs its own App ID `app.clowdy.mobile.nightly` with Push Notifications, its own App Store Connect record and profile, and the `mobile-nightly-release` GitHub environment. The certificate and both keys can be reused. See [RELEASING.md](../../apps/mobile/RELEASING.md#nightly-from-next).
