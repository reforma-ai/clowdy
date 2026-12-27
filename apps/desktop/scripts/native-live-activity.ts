import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { $ } from 'bun';

import type { RuntimeTarget } from './bun-runtime';

const root = path.resolve(import.meta.dir, '..');
const sourceDir = path.join(root, 'native/live-activity');
const appexEntitlements = path.join(root, 'build/entitlements.mac.appex.plist');
const MIN_SDK = { major: 27, minor: 3 } as const;

export function supportsLiveActivitySdk(sdkVersion: string): boolean {
    const [majorText, minorText = '0'] = sdkVersion.trim().split('.');
    const major = Number(majorText);
    const minor = Number(minorText);
    if (!Number.isFinite(major) || !Number.isFinite(minor)) return false;
    return major > MIN_SDK.major || (major === MIN_SDK.major && minor >= MIN_SDK.minor);
}

function appexInfoPlist(version: string): string {
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleDevelopmentRegion</key>
    <string>en</string>
    <key>CFBundleDisplayName</key>
    <string>Clowdy Live Activity</string>
    <key>CFBundleExecutable</key>
    <string>ClowdyLiveActivity</string>
    <key>CFBundleIdentifier</key>
    <string>app.clowdy.desktop.live-activity</string>
    <key>CFBundleInfoDictionaryVersion</key>
    <string>6.0</string>
    <key>CFBundleName</key>
    <string>ClowdyLiveActivity</string>
    <key>CFBundlePackageType</key>
    <string>XPC!</string>
    <key>CFBundleShortVersionString</key>
    <string>${version}</string>
    <key>CFBundleVersion</key>
    <string>${version}</string>
    <key>LSMinimumSystemVersion</key>
    <string>27.3</string>
    <key>NSSupportsLiveActivities</key>
    <true/>
    <key>NSExtension</key>
    <dict>
        <key>NSExtensionPointIdentifier</key>
        <string>com.apple.widgetkit-extension</string>
    </dict>
</dict>
</plist>
`;
}

/**
 * Builds `live-activity.node` and the embedded `ClowdyLiveActivity.appex` WidgetKit extension on macOS 27.3+ SDKs.
 * Older Xcode SDKs (for example GitHub runners prior to macOS 27.3) skip cleanly so existing builds still succeed.
 */
export async function buildNativeLiveActivity(targets: readonly RuntimeTarget[]): Promise<void> {
    const macTargets = targets.filter(target => target.startsWith('darwin-'));
    if (!macTargets.length) return;
    if (process.platform !== 'darwin') {
        throw new Error('Building the macOS Live Activity addon requires macOS and Xcode');
    }

    const sdkVersion = (await $`xcrun --show-sdk-version`.text()).trim();
    if (!supportsLiveActivitySdk(sdkVersion)) {
        console.warn(`Skipping macOS Live Activity build: Xcode SDK ${sdkVersion} is older than 27.3`);
        return;
    }

    const sdkPath = (await $`xcrun --show-sdk-path`.text()).trim();
    const headers = path.dirname(Bun.resolveSync('node-api-headers/package.json', root));
    const manifest = (await Bun.file(path.join(root, 'package.json')).json()) as { version: string };
    const sharedSwift = path.join(sourceDir, 'SharedAttributes.swift');
    const bridgeSwift = path.join(sourceDir, 'ActivityBridge.swift');
    const bridgeMm = path.join(sourceDir, 'liveActivityBridge.mm');
    const widgetSwift = path.join(sourceDir, 'ClowdyLiveActivityWidget.swift');
    const listSwift = path.join(sourceDir, 'ActivityList.swift');
    // Imported here: it renders the app's icons, which a build without the widget does not need.
    // A clean checkout has no generated icons yet.
    await $`bunx turbo run build --filter=@clowdy/icons`.cwd(path.resolve(root, '../..'));
    const { islandMarksSwift } = await import('./island-marks');

    for (const target of macTargets) {
        const arch = target === 'darwin-arm64' ? 'arm64' : 'x86_64';
        const outDir = path.join(root, 'runtime', target);
        const buildTmp = path.join(outDir, 'live-activity-build');
        const bridgeObj = path.join(buildTmp, 'ActivityBridge.o');
        const marksSwift = path.join(buildTmp, 'IslandMarks.swift');
        const nodeOut = path.join(outDir, 'live-activity.node');
        const appexDir = path.join(outDir, 'ClowdyLiveActivity.appex');
        const appexContents = path.join(appexDir, 'Contents');
        const appexMacOs = path.join(appexContents, 'MacOS');

        await mkdir(buildTmp, { recursive: true });
        await rm(appexDir, { recursive: true, force: true });
        await mkdir(appexMacOs, { recursive: true });

        await $`xcrun swiftc -c -whole-module-optimization -parse-as-library -target ${arch}-apple-macos13.0 -sdk ${sdkPath} ${sharedSwift} ${bridgeSwift} -o ${bridgeObj}`;
        await $`xcrun clang++ -std=c++17 -Wall -bundle -undefined dynamic_lookup -arch ${arch} -mmacosx-version-min=13.0 -I${path.join(headers, 'include')} -weak_framework ActivityKit -framework AppKit -framework Foundation -Wl,-rpath,/usr/lib/swift ${bridgeMm} ${bridgeObj} -o ${nodeOut}`;

        await writeFile(path.join(appexContents, 'Info.plist'), appexInfoPlist(manifest.version));
        await writeFile(marksSwift, islandMarksSwift());
        await $`xcrun swiftc -parse-as-library -target ${arch}-apple-macos27.3 -sdk ${sdkPath} -application-extension ${sharedSwift} ${listSwift} ${marksSwift} ${widgetSwift} -framework WidgetKit -framework SwiftUI -framework ActivityKit -Xlinker -e -Xlinker _NSExtensionMain -o ${path.join(appexMacOs, 'ClowdyLiveActivity')}`;
        await rm(buildTmp, { recursive: true, force: true });
        await $`codesign --force --sign - --entitlements ${appexEntitlements} ${appexDir}`;
    }
}
