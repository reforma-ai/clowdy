#!/usr/bin/env bash
set -euo pipefail

channel="${CLOWDY_MOBILE_CHANNEL:-stable}"
case "$channel" in
    stable)
        bundle_id=app.clowdy.mobile
        display_name=Clowdy
        url_scheme=clowdy
        release_environment=mobile-release
        ;;
    nightly)
        bundle_id=app.clowdy.mobile.nightly
        display_name='Clowdy Nightly'
        url_scheme=clowdy-nightly
        release_environment=mobile-nightly-release
        ;;
    *)
        echo '::error::CLOWDY_MOBILE_CHANNEL must be stable or nightly'
        exit 1
        ;;
esac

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

if [[ "${1:-}" == --archive-only ]]; then
    if [[ "$channel" != nightly || "$#" != 2 || -z "${2:-}" ]]; then
        echo '::error::Set CLOWDY_MOBILE_CHANNEL=nightly and pass --archive-only <archive-path>'
        exit 1
    fi
    build_archive "$2" CODE_SIGNING_ALLOWED=NO
    exit 0
fi

if [[ "$channel" == nightly ]]; then
    if [[ "$#" != 1 || ! -d "${1:-}" ]]; then
        echo '::error::Nightly TestFlight export requires a prebuilt .xcarchive directory'
        exit 1
    fi
    archive="$1"
    archive_plist="$archive/Info.plist"
    app_plist="$archive/Products/Applications/App.app/Info.plist"
    # A failed-job rerun may export an archive produced by an earlier attempt of the same workflow run.
    app_build="$(plutil -extract CFBundleVersion raw "$app_plist")"
    if [[ "$(plutil -extract ApplicationProperties.ApplicationPath raw "$archive_plist")" != Applications/App.app ||
        "$(plutil -extract ApplicationProperties.CFBundleIdentifier raw "$archive_plist")" != "$bundle_id" ||
        "$(plutil -extract ApplicationProperties.CFBundleShortVersionString raw "$archive_plist")" != "$VERSION" ||
        "$(plutil -extract ApplicationProperties.CFBundleVersion raw "$archive_plist")" != "$app_build" ||
        "$(plutil -extract CFBundleIdentifier raw "$app_plist")" != "$bundle_id" ||
        "$(plutil -extract CFBundleShortVersionString raw "$app_plist")" != "$VERSION" ||
        "$(plutil -extract CFBundleDisplayName raw "$app_plist")" != "$display_name" ||
        "$(plutil -extract CFBundleURLTypes.0.CFBundleURLSchemes.0 raw "$app_plist")" != "$url_scheme" ||
        "${app_build%%.*}" != "$GITHUB_RUN_NUMBER" || ! "$app_build" =~ ^[1-9][0-9]*\.[1-9][0-9]*$ ]]; then
        echo '::error::The iOS archive must match the Nightly app, version and workflow run'
        exit 1
    fi
elif [[ "$#" != 0 ]]; then
    echo '::error::Stable TestFlight archives are built during upload without an archive argument'
    exit 1
fi

: "${APPLE_TEAM_ID:?Set the Apple Developer team ID}"
: "${IOS_DISTRIBUTION_CERTIFICATE:?Set the base64 Apple Distribution certificate in $release_environment}"
: "${IOS_DISTRIBUTION_PASSWORD:?Set the certificate password in $release_environment}"
: "${IOS_PROVISIONING_PROFILE:?Set the base64 App Store provisioning profile in $release_environment}"
: "${APPLE_API_KEY:?Set the base64 App Store Connect API key in $release_environment}"
: "${APPLE_API_KEY_ID:?Set the App Store Connect key ID in $release_environment}"
: "${APPLE_API_ISSUER:?Set the App Store Connect issuer ID in $release_environment}"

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

security cms -D -i "$profile" > "$signing_dir/profile.plist"
profile_uuid="$(plutil -extract UUID raw "$signing_dir/profile.plist")"
profile_app="$(/usr/libexec/PlistBuddy -c 'Print :Entitlements:application-identifier' "$signing_dir/profile.plist")"
profile_team="$(plutil -extract TeamIdentifier.0 raw "$signing_dir/profile.plist")"
profile_aps="$(/usr/libexec/PlistBuddy -c 'Print :Entitlements:aps-environment' "$signing_dir/profile.plist" 2>/dev/null || true)"
if [[ "$profile_team" != "$APPLE_TEAM_ID" || "${profile_app#*.}" != "$bundle_id" ]]; then
    echo "::error::The iOS provisioning profile must match $bundle_id and APPLE_TEAM_ID"
    exit 1
fi
if [[ -z "$profile_aps" ]]; then
    echo "::error::The iOS provisioning profile for $bundle_id must include the Push Notifications capability (aps-environment)"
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

if [[ "$channel" == stable ]]; then
    archive="$signing_dir/Clowdy.xcarchive"
    build_archive "$archive" DEVELOPMENT_TEAM="$APPLE_TEAM_ID" CLOWDY_IOS_SIGNING_STYLE=Manual \
        CLOWDY_IOS_SIGNING_IDENTITY='Apple Distribution' CLOWDY_IOS_PROVISIONING_PROFILE="$profile_uuid"
else
    # Unsigned Nightly archives skip ProcessProductPackaging, so stamp the push entitlement before exportArchive re-signs.
    nightly_entitlements="$signing_dir/nightly.entitlements"
    cp apps/mobile/ios/App/App/App.entitlements "$nightly_entitlements"
    plutil -replace aps-environment -string "$profile_aps" "$nightly_entitlements"
    codesign --force --sign 'Apple Distribution' --keychain "$keychain" \
        --entitlements "$nightly_entitlements" "$archive/Products/Applications/App.app"
fi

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
