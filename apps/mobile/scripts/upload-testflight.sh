#!/usr/bin/env bash
set -euo pipefail

bundle_id=app.clowdy.mobile
notification_service_bundle_id="${bundle_id}.NotificationService"
app_group_id="group.${bundle_id}"
display_name=Clowdy
url_scheme=clowdy
release_environment=mobile-release

# Encode PEM public keys onto one line before passing them to PlistBuddy.
app_plist=apps/mobile/ios/App/App/Info.plist
set_plist_string() {
    local key="$1" value="$2"
    /usr/libexec/PlistBuddy -c "Delete :$key" "$app_plist" 2>/dev/null || true
    /usr/libexec/PlistBuddy -c "Add :$key string \"$value\"" "$app_plist"
}
if [[ -n "${CLOWDY_BUNDLED_WEB_VERSION:-}" ]]; then
    plutil -replace ClowdyBundledWebVersion -integer "$CLOWDY_BUNDLED_WEB_VERSION" "$app_plist"
fi
if [[ -n "${CLOWDY_SHELL_VERSION:-}" ]]; then set_plist_string ClowdyShellVersion "$CLOWDY_SHELL_VERSION"; fi
if [[ -n "${CLOWDY_OTA_PUBLIC_KEY:-}" ]]; then set_plist_string ClowdyOtaPublicKey "$(printf '%s' "$CLOWDY_OTA_PUBLIC_KEY" | base64 | tr -d '\n')"; fi
if [[ -n "${CLOWDY_DEV_OTA_PUBLIC_KEY:-}" ]]; then set_plist_string ClowdyDevOtaPublicKey "$(printf '%s' "$CLOWDY_DEV_OTA_PUBLIC_KEY" | base64 | tr -d '\n')"; fi

: "${VERSION:?Set the mobile release version}"

build_archive() {
    local archive_path="$1"
    shift
    xcodebuild -project apps/mobile/ios/App/App.xcodeproj -scheme App -configuration Release \
        -destination 'generic/platform=iOS' -archivePath "$archive_path" \
        CLOWDY_IOS_BUNDLE_ID="$bundle_id" CLOWDY_IOS_DISPLAY_NAME="$display_name" CLOWDY_IOS_URL_SCHEME="$url_scheme" \
        MARKETING_VERSION="$VERSION" CURRENT_PROJECT_VERSION="$GITHUB_RUN_NUMBER.$GITHUB_RUN_ATTEMPT" \
        "$@" archive
}

if [[ "$#" != 0 ]]; then
    echo '::error::TestFlight archives are built during upload without an archive argument'
    exit 1
fi

: "${APPLE_TEAM_ID:?Set the Apple Developer team ID}"
: "${IOS_DISTRIBUTION_CERTIFICATE:?Set the base64 Apple Distribution certificate in $release_environment}"
: "${IOS_DISTRIBUTION_PASSWORD:?Set the certificate password in $release_environment}"
: "${IOS_PROVISIONING_PROFILE:?Set the base64 App Store provisioning profile in $release_environment}"
: "${IOS_NOTIFICATION_SERVICE_PROVISIONING_PROFILE:?Set the base64 App Store provisioning profile for $notification_service_bundle_id in $release_environment}"
: "${APPLE_API_KEY:?Set the base64 App Store Connect API key in $release_environment}"
: "${APPLE_API_KEY_ID:?Set the App Store Connect key ID in $release_environment}"
: "${APPLE_API_ISSUER:?Set the App Store Connect issuer ID in $release_environment}"

umask 077
signing_dir="$(mktemp -d "$RUNNER_TEMP/ios-signing.XXXXXX")"
keychain="$signing_dir/ios.keychain-db"
profile_path=''
extension_profile_path=''
cleanup() {
    security delete-keychain "$keychain" >/dev/null 2>&1 || true
    if [[ -n "$profile_path" ]]; then rm -f "$profile_path"; fi
    if [[ -n "$extension_profile_path" ]]; then rm -f "$extension_profile_path"; fi
    rm -rf "$signing_dir"
}
trap cleanup EXIT

certificate="$signing_dir/distribution.p12"
profile="$signing_dir/app-store.mobileprovision"
extension_profile="$signing_dir/notification-service.mobileprovision"
api_key="$signing_dir/AuthKey_${APPLE_API_KEY_ID}.p8"
printf '%s' "$IOS_DISTRIBUTION_CERTIFICATE" | base64 --decode > "$certificate"
printf '%s' "$IOS_PROVISIONING_PROFILE" | base64 --decode > "$profile"
printf '%s' "$IOS_NOTIFICATION_SERVICE_PROVISIONING_PROFILE" | base64 --decode > "$extension_profile"
printf '%s' "$APPLE_API_KEY" | base64 --decode > "$api_key"
unset IOS_DISTRIBUTION_CERTIFICATE IOS_PROVISIONING_PROFILE IOS_NOTIFICATION_SERVICE_PROVISIONING_PROFILE APPLE_API_KEY

security cms -D -i "$profile" > "$signing_dir/profile.plist"
profile_uuid="$(plutil -extract UUID raw "$signing_dir/profile.plist")"
profile_app="$(/usr/libexec/PlistBuddy -c 'Print :Entitlements:application-identifier' "$signing_dir/profile.plist")"
profile_team="$(plutil -extract TeamIdentifier.0 raw "$signing_dir/profile.plist")"
profile_aps="$(/usr/libexec/PlistBuddy -c 'Print :Entitlements:aps-environment' "$signing_dir/profile.plist" 2>/dev/null || true)"
profile_comm="$(/usr/libexec/PlistBuddy -c 'Print :Entitlements:com.apple.developer.usernotifications.communication' "$signing_dir/profile.plist" 2>/dev/null || true)"
profile_groups="$(/usr/libexec/PlistBuddy -c 'Print :Entitlements:com.apple.security.application-groups' "$signing_dir/profile.plist" 2>/dev/null || true)"
if [[ "$profile_team" != "$APPLE_TEAM_ID" || "${profile_app#*.}" != "$bundle_id" ]]; then
    echo "::error::The iOS provisioning profile must match $bundle_id and APPLE_TEAM_ID"
    exit 1
fi
if [[ -z "$profile_aps" ]]; then
    echo "::error::The iOS provisioning profile for $bundle_id must include the Push Notifications capability (aps-environment)"
    exit 1
fi
if [[ "$profile_comm" != "true" ]]; then
    echo "::error::The iOS provisioning profile for $bundle_id must include the Communication Notifications capability (com.apple.developer.usernotifications.communication)"
    exit 1
fi
if [[ "$profile_groups" != *"$app_group_id"* ]]; then
    echo "::error::The iOS provisioning profile for $bundle_id must include App Group $app_group_id"
    exit 1
fi

security cms -D -i "$extension_profile" > "$signing_dir/extension-profile.plist"
extension_profile_uuid="$(plutil -extract UUID raw "$signing_dir/extension-profile.plist")"
extension_profile_app="$(/usr/libexec/PlistBuddy -c 'Print :Entitlements:application-identifier' "$signing_dir/extension-profile.plist")"
extension_profile_team="$(plutil -extract TeamIdentifier.0 raw "$signing_dir/extension-profile.plist")"
extension_profile_groups="$(/usr/libexec/PlistBuddy -c 'Print :Entitlements:com.apple.security.application-groups' "$signing_dir/extension-profile.plist" 2>/dev/null || true)"
if [[ "$extension_profile_team" != "$APPLE_TEAM_ID" || "${extension_profile_app#*.}" != "$notification_service_bundle_id" ]]; then
    echo "::error::The Notification Service provisioning profile must match $notification_service_bundle_id and APPLE_TEAM_ID"
    exit 1
fi
if [[ "$extension_profile_groups" != *"$app_group_id"* ]]; then
    echo "::error::The Notification Service provisioning profile for $notification_service_bundle_id must include App Group $app_group_id"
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
extension_profile_path="$profiles_dir/$extension_profile_uuid.mobileprovision"
cp "$profile" "$profile_path"
cp "$extension_profile" "$extension_profile_path"

archive="$signing_dir/Clowdy.xcarchive"
build_archive "$archive" DEVELOPMENT_TEAM="$APPLE_TEAM_ID" CLOWDY_IOS_SIGNING_STYLE=Manual \
    CLOWDY_IOS_SIGNING_IDENTITY='Apple Distribution' CLOWDY_IOS_PROVISIONING_PROFILE="$profile_uuid" \
    CLOWDY_IOS_NOTIFICATION_SERVICE_PROVISIONING_PROFILE="$extension_profile_uuid"

export_options="$signing_dir/ExportOptions.plist"
plutil -create xml1 "$export_options"
plutil -insert method -string app-store-connect "$export_options"
plutil -insert destination -string upload "$export_options"
plutil -insert teamID -string "$APPLE_TEAM_ID" "$export_options"
plutil -insert signingStyle -string manual "$export_options"
plutil -insert signingCertificate -string 'Apple Distribution' "$export_options"
plutil -insert provisioningProfiles -json "{\"$bundle_id\":\"$profile_uuid\",\"$notification_service_bundle_id\":\"$extension_profile_uuid\"}" "$export_options"
plutil -insert manageAppVersionAndBuildNumber -bool NO "$export_options"

xcodebuild -exportArchive -archivePath "$archive" -exportPath "$signing_dir/export" \
    -exportOptionsPlist "$export_options" -allowProvisioningUpdates \
    -authenticationKeyPath "$api_key" -authenticationKeyID "$APPLE_API_KEY_ID" \
    -authenticationKeyIssuerID "$APPLE_API_ISSUER"
