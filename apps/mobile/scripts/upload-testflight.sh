#!/usr/bin/env bash
set -euo pipefail

: "${VERSION:?Set the desktop release version}"
: "${APPLE_TEAM_ID:?Set the Apple Developer team ID}"
: "${IOS_DISTRIBUTION_CERTIFICATE:?Set the base64 Apple Distribution certificate in mobile-release}"
: "${IOS_DISTRIBUTION_PASSWORD:?Set the certificate password in mobile-release}"
: "${IOS_PROVISIONING_PROFILE:?Set the base64 App Store provisioning profile in mobile-release}"
: "${APPLE_API_KEY:?Set the base64 App Store Connect API key in mobile-release}"
: "${APPLE_API_KEY_ID:?Set the App Store Connect key ID in mobile-release}"
: "${APPLE_API_ISSUER:?Set the App Store Connect issuer ID in mobile-release}"

umask 077
signing_dir="$(mktemp -d "$RUNNER_TEMP/ios-signing.XXXXXX")"
keychain="$signing_dir/ios.keychain-db"
profile_path=''
cleanup() {
    security delete-keychain "$keychain" >/dev/null 2>&1 || true
    if [[ -n "$profile_path" ]]; then rm -f "$profile_path"; fi
    rm -rf "$signing_dir"
}
trap cleanup EXIT

certificate="$signing_dir/distribution.p12"
profile="$signing_dir/app-store.mobileprovision"
api_key="$signing_dir/AuthKey_${APPLE_API_KEY_ID}.p8"
printf '%s' "$IOS_DISTRIBUTION_CERTIFICATE" | base64 --decode > "$certificate"
printf '%s' "$IOS_PROVISIONING_PROFILE" | base64 --decode > "$profile"
printf '%s' "$APPLE_API_KEY" | base64 --decode > "$api_key"
unset IOS_DISTRIBUTION_CERTIFICATE IOS_PROVISIONING_PROFILE APPLE_API_KEY

bundle_id=app.clowdy.mobile
security cms -D -i "$profile" > "$signing_dir/profile.plist"
profile_uuid="$(plutil -extract UUID raw "$signing_dir/profile.plist")"
profile_app="$(/usr/libexec/PlistBuddy -c 'Print :Entitlements:application-identifier' "$signing_dir/profile.plist")"
profile_team="$(plutil -extract TeamIdentifier.0 raw "$signing_dir/profile.plist")"
if [[ "$profile_team" != "$APPLE_TEAM_ID" || "$profile_app" != *."$bundle_id" ]]; then
    echo '::error::The iOS provisioning profile must match app.clowdy.mobile and APPLE_TEAM_ID'
    exit 1
fi

keychain_password="$(uuidgen)"
security create-keychain -p "$keychain_password" "$keychain"
security set-keychain-settings -lut 21600 "$keychain"
security unlock-keychain -p "$keychain_password" "$keychain"
security import "$certificate" -P "$IOS_DISTRIBUTION_PASSWORD" -t cert -f pkcs12 -k "$keychain"
security set-key-partition-list -S apple-tool:,apple: -s -k "$keychain_password" "$keychain" >/dev/null
security list-keychains -d user -s "$keychain"
unset IOS_DISTRIBUTION_PASSWORD

profiles_dir="$HOME/Library/Developer/Xcode/UserData/Provisioning Profiles"
mkdir -p "$profiles_dir"
profile_path="$profiles_dir/$profile_uuid.mobileprovision"
cp "$profile" "$profile_path"

archive="$signing_dir/Clowdy.xcarchive"
xcodebuild -project apps/mobile/ios/App/App.xcodeproj -scheme App -configuration Release \
    -destination 'generic/platform=iOS' -archivePath "$archive" \
    DEVELOPMENT_TEAM="$APPLE_TEAM_ID" CLOWDY_IOS_SIGNING_STYLE=Manual \
    CLOWDY_IOS_SIGNING_IDENTITY='Apple Distribution' CLOWDY_IOS_PROVISIONING_PROFILE="$profile_uuid" \
    MARKETING_VERSION="$VERSION" CURRENT_PROJECT_VERSION="$GITHUB_RUN_NUMBER.$GITHUB_RUN_ATTEMPT" \
    archive

export_options="$signing_dir/ExportOptions.plist"
plutil -create xml1 "$export_options"
plutil -insert method -string app-store-connect "$export_options"
plutil -insert destination -string upload "$export_options"
plutil -insert teamID -string "$APPLE_TEAM_ID" "$export_options"
plutil -insert signingStyle -string manual "$export_options"
plutil -insert signingCertificate -string 'Apple Distribution' "$export_options"
plutil -insert provisioningProfiles -json "{\"$bundle_id\":\"$profile_uuid\"}" "$export_options"
plutil -insert manageAppVersionAndBuildNumber -bool NO "$export_options"

xcodebuild -exportArchive -archivePath "$archive" -exportPath "$signing_dir/export" \
    -exportOptionsPlist "$export_options" -allowProvisioningUpdates \
    -authenticationKeyPath "$api_key" -authenticationKeyID "$APPLE_API_KEY_ID" \
    -authenticationKeyIssuerID "$APPLE_API_ISSUER"
