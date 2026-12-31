# Clowdy: Apple setup for iPhone and iPad

You are setting up the Apple side of the Clowdy app, so it can be installed through TestFlight and receive push notifications. The app itself is ready. No coding is needed, and one app covers iPhone and iPad.

At the end you hand over four files, two Key IDs, one Issuer ID and one password to the person who sent you this document.

## Before you start

You need:

- the **Account Holder** or **Admin** role in the Apple Developer team with Team ID `3C45YR23FQ`. Check it under [Membership details](https://developer.apple.com/account#MembershipDetailsCard)
- a Mac with Xcode, signed in to that team
- a shared password manager vault for the handover

Two rules:

- **Follow the order.** Push Notifications must be on before you create the profile in step 4, or the profile has to be made again.
- **Both `.p8` keys can be downloaded only once.** Save each one in the password manager right away. Do not send files, passwords or keys by email or messenger.

| You create | Used for |
| --- | --- |
| `clowdy-ios.p12` and its password | Signing the app |
| `clowdy-ios.mobileprovision` | Signing the app |
| `clowdy-testflight.p8`, its Key ID and the Issuer ID | Uploading builds to TestFlight |
| `clowdy-apns.p8` and its Key ID | Sending push notifications |

## 1. Register the app ID with push

- [ ] Open [Identifiers](https://developer.apple.com/account/resources/identifiers/list) and look for `app.clowdy.mobile`.
- [ ] If it is missing, click **+**, choose **App IDs → App**, and enter the description `Clowdy` and the **Explicit** Bundle ID `app.clowdy.mobile`.
- [ ] In the list of capabilities, turn on **Push Notifications**, then save. Skip the **Configure** button for certificates beside it: Clowdy uses a key instead (step 6).

[Apple's guide](https://developer.apple.com/help/account/identifiers/enable-app-capabilities/)

## 2. Create the app in App Store Connect

- [ ] Open [Apps](https://appstoreconnect.apple.com/apps) and look for an app with the Bundle ID `app.clowdy.mobile`.
- [ ] If it is missing, click **+ → New App** and enter:

  | Field | Value |
  | --- | --- |
  | Platform | iOS |
  | Name | `Clowdy` |
  | Primary language | English |
  | Bundle ID | `app.clowdy.mobile` |
  | SKU | `clowdy-mobile` |
  | User access | Full Access |

If Apple says the name is taken, stop and ask which name to use. If it asks to accept an agreement, the Account Holder does that under **Business**. Nothing has to be submitted to the App Store.

[Apple's guide](https://developer.apple.com/help/app-store-connect/create-an-app-record/add-a-new-app)

## 3. Export the signing certificate

- [ ] In Xcode, open **Settings → Accounts**, select the team, then **Manage Certificates**.
- [ ] Use an existing **Apple Distribution** certificate if this Mac has its private key. Otherwise click **+ → Apple Distribution**. If Apple says the limit is reached, ask before revoking anything: other apps may use the old certificate.
- [ ] Right-click the certificate and choose **Export Certificate**. Set a strong password and save the file as `clowdy-ios.p12`.

If **Export Certificate** is unavailable, the private key is on another Mac. Export it there or create a new certificate.

[Apple's guide](https://developer.apple.com/documentation/xcode/sharing-your-teams-signing-certificates)

## 4. Create the profile

- [ ] Open [Profiles](https://developer.apple.com/account/resources/profiles/list) and click **+**.
- [ ] Under **Distribution**, choose **App Store Connect**, then **Continue**.
- [ ] Select the App ID `app.clowdy.mobile`, then the same certificate as in step 3.
- [ ] Name it `Clowdy App Store`, then click **Generate** and **Download**. Rename the file to `clowdy-ios.mobileprovision`.
- [ ] Check that it includes push. In Terminal, this must print `production`:

  ```bash
  security cms -D -i ~/Downloads/clowdy-ios.mobileprovision | plutil -extract Entitlements.aps-environment raw -
  ```

If it prints an error, turn on Push Notifications as in step 1, then open the profile, click **Edit → Generate** and download it again.

[Apple's guide](https://developer.apple.com/help/account/provisioning-profiles/create-an-app-store-provisioning-profile/)

## 5. Create the upload key

- [ ] In App Store Connect, open [Users and Access → Integrations → App Store Connect API](https://appstoreconnect.apple.com/access/integrations/api) and stay on **Team Keys**. If the page offers **Request Access**, the Account Holder does that first.
- [ ] Create a key named `Clowdy TestFlight` with the **Developer** role.
- [ ] Download it and rename the file to `clowdy-testflight.p8`.
- [ ] Copy its **Key ID** and the **Issuer ID** shown above the list.

[Apple's guide](https://developer.apple.com/help/app-store-connect/get-started/app-store-connect-api/)

## 6. Create the push key

This is a different key from step 5, on a different site.

- [ ] Open [Keys](https://developer.apple.com/account/resources/authkeys/list) in the developer account and click **+**.
- [ ] Name it `Clowdy Push` and select **Apple Push Notification service**.
- [ ] Click **Configure**. Choose an environment that includes **Production** (both, if offered) and the key type **Team Scoped**.
- [ ] Confirm and download it. Rename the file to `clowdy-apns.p8`.
- [ ] Copy its **Key ID**.

If Apple says the limit of push keys is reached, ask before revoking one: other apps may stop receiving notifications.

[Apple's guide](https://developer.apple.com/help/account/keys/create-a-private-key/)

## 7. Hand everything over

Put these entries in the shared vault. Attach the files as files instead of pasting their text.

| Entry | Contents |
| --- | --- |
| **Clowdy – Apple Distribution certificate** | `clowdy-ios.p12` and its password |
| **Clowdy – App Store profile** | `clowdy-ios.mobileprovision` |
| **Clowdy – TestFlight upload key** | `clowdy-testflight.p8`, Key ID, Issuer ID |
| **Clowdy – Apple push key (server)** | `clowdy-apns.p8`, Key ID |

- [ ] Open each entry once and check that the file downloads.
- [ ] Write that the Apple setup is ready, without attaching anything.
- [ ] After they confirm that everything works, delete the files from your Downloads folder.

## 8. Later: open the TestFlight build

Once the first build is uploaded, you will be asked to do this in **App Store Connect → Clowdy → TestFlight**:

- [ ] Answer the export compliance question, if Apple asks. Ask for the answer if you are unsure.
- [ ] Create a group under **Internal Testing** and add the testers. An internal tester must first be a user of the team in **Users and Access**.

[Apple's guide](https://developer.apple.com/help/app-store-connect/test-a-beta-version/add-internal-testers/)
