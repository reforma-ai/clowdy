import type { DeviceToolId, MessageDescriptor } from '@clowdy/protocol';

/** Tools managed directly by `ToolsService` (as opposed to `git`, `gh`, `glab` which delegate to Source Control services). */
export type ManagedToolId = Exclude<DeviceToolId, 'git' | 'gh' | 'glab'>;

export interface ToolCatalogEntry {
    id: ManagedToolId;
    name: string;
    /** Programs this tool provides, primary first, used to match `missingProgram` from failed setup steps. */
    programs: readonly string[];
    /** Programs that must all be present for the tool to count as installed (defaults to `[programs[0]]`). */
    requiredPrograms?: readonly string[];
    /** Arguments passed to the primary binary to read its version. */
    versionArgs: readonly string[];
    required?: true;
    /** The only systems the tool exists on; every system when absent. */
    platforms?: readonly NodeJS.Platform[];
    installGuide: string;
    /** What to know of a missing tool Clowdy has no installer for. */
    note?: string;
    /** Terms the installer accepts without asking, so the person has to before it starts. */
    licenseUrl?: string;
    /** Package names per Linux package manager, used as fallback where no official home-folder build fits (or for Docker). */
    linuxPackages?: Partial<Record<'apt-get' | 'dnf' | 'pacman' | 'zypper' | 'apk', readonly string[]>>;
    /** Homebrew formula or cask fallback on macOS. */
    brew?: { name: string; cask?: true };
    /** Exact winget package ID on Windows. */
    winget?: { id: string; note?: string };
}

/**
 * Fixed official HTTPS addresses used by the device tools catalog.
 * No address or version ever comes from a project file or HTTP request.
 */
export const OFFICIAL_URLS = {
    nodeDist: 'https://nodejs.org/dist',
    bunInstallScript: 'https://bun.com/install',
    pnpmInstallScript: 'https://get.pnpm.io/install.sh',
    uvInstallScript: 'https://astral.sh/uv/install.sh',
    ripgrepLatestApi: 'https://api.github.com/repos/BurntSushi/ripgrep/releases/latest',
    jqLatestApi: 'https://api.github.com/repos/jqlang/jq/releases/latest',
    adoptiumReleasesApi: 'https://api.adoptium.net/v3/info/available_releases',
    adoptiumAssetsApi: 'https://api.adoptium.net/v3/assets/latest',
    goDownloadsJson: 'https://go.dev/dl/?mode=json',
    goDownloadsBase: 'https://go.dev/dl',
    rustupInstallScript: 'https://sh.rustup.rs',
    dotnetInstallScript: 'https://dot.net/v1/dotnet-install.sh',
    /** Followed by `/<system>_<arch>/install.sh`. */
    androidCli: 'https://dl.google.com/android/cli/latest',
    flutterRepository: 'https://github.com/flutter/flutter.git',
} as const;

export const DOCKER_DESKTOP_NOTE = 'Docker Desktop has its own license terms and may require administrator rights';
export const ADMIN_RIGHTS_NOTE = 'Requires administrator rights';
export const WINGET_ADMIN_NOTE = 'May require administrator rights';
export const XCODE_NOTE = 'Install from the App Store with your Apple ID';

/** The translation of each note of the catalog. */
export const TOOL_NOTE_MESSAGES: Readonly<Record<string, MessageDescriptor>> = {
    [DOCKER_DESKTOP_NOTE]: { key: 'daemon_tool_docker_desktop' },
    [ADMIN_RIGHTS_NOTE]: { key: 'daemon_tool_admin' },
    [WINGET_ADMIN_NOTE]: { key: 'daemon_tool_admin_may' },
    [XCODE_NOTE]: { key: 'daemon_tool_xcode' },
};

/**
 * The ordered catalog of developer tools managed by `ToolsService`.
 * `git`, `gh` and `glab` follow after these in `GET /v1/tools` by delegating to `GitHubSetupService` and `GitLabSetupService`.
 */
export const MANAGED_TOOLS: readonly ToolCatalogEntry[] = [
    {
        id: 'node',
        name: 'Node.js',
        programs: ['node', 'npm', 'npx'],
        requiredPrograms: ['node', 'npm'],
        versionArgs: ['--version'],
        required: true,
        installGuide: 'https://nodejs.org/en/download',
        linuxPackages: {
            'apt-get': ['nodejs', 'npm'],
            dnf: ['nodejs'],
            pacman: ['nodejs', 'npm'],
            zypper: ['nodejs-default', 'npm-default'],
            apk: ['nodejs', 'npm'],
        },
        brew: { name: 'node' },
        winget: { id: 'OpenJS.NodeJS.LTS', note: WINGET_ADMIN_NOTE },
    },
    {
        id: 'bun',
        name: 'Bun',
        programs: ['bun', 'bunx'],
        versionArgs: ['--version'],
        installGuide: 'https://bun.com/docs/installation',
        linuxPackages: {
            pacman: ['bun'],
            zypper: ['bun'],
        },
        brew: { name: 'oven-sh/bun/bun' },
        winget: { id: 'Oven-sh.Bun' },
    },
    {
        id: 'pnpm',
        name: 'pnpm',
        programs: ['pnpm', 'pnpx'],
        versionArgs: ['--version'],
        installGuide: 'https://pnpm.io/installation',
        linuxPackages: {
            dnf: ['pnpm'],
            pacman: ['pnpm'],
            apk: ['pnpm'],
        },
        brew: { name: 'pnpm' },
        winget: { id: 'pnpm.pnpm' },
    },
    {
        id: 'python',
        name: 'Python',
        programs: ['python3', 'python', 'pip3', 'pip'],
        versionArgs: ['--version'],
        installGuide: 'https://www.python.org/downloads/',
        linuxPackages: {
            'apt-get': ['python3'],
            dnf: ['python3'],
            pacman: ['python'],
            zypper: ['python3'],
            apk: ['python3'],
        },
        brew: { name: 'python@3.14' },
        winget: { id: 'Python.Python.3.15' },
    },
    {
        id: 'uv',
        name: 'uv',
        programs: ['uv', 'uvx'],
        versionArgs: ['--version'],
        installGuide: 'https://docs.astral.sh/uv/getting-started/installation/',
        linuxPackages: {
            dnf: ['uv'],
            pacman: ['uv'],
            apk: ['uv'],
        },
        brew: { name: 'uv' },
        winget: { id: 'astral-sh.uv' },
    },
    {
        id: 'ripgrep',
        name: 'ripgrep',
        programs: ['rg'],
        versionArgs: ['--version'],
        installGuide: 'https://github.com/BurntSushi/ripgrep#installation',
        linuxPackages: {
            'apt-get': ['ripgrep'],
            dnf: ['ripgrep'],
            pacman: ['ripgrep'],
            zypper: ['ripgrep'],
            apk: ['ripgrep'],
        },
        brew: { name: 'ripgrep' },
        winget: { id: 'BurntSushi.ripgrep.MSVC' },
    },
    {
        id: 'jq',
        name: 'jq',
        programs: ['jq'],
        versionArgs: ['--version'],
        installGuide: 'https://jqlang.org/download/',
        linuxPackages: {
            'apt-get': ['jq'],
            dnf: ['jq'],
            pacman: ['jq'],
            zypper: ['jq'],
            apk: ['jq'],
        },
        brew: { name: 'jq' },
        winget: { id: 'jqlang.jq' },
    },
    {
        id: 'java',
        name: 'Java',
        programs: ['java', 'javac'],
        versionArgs: ['-version'],
        installGuide: 'https://adoptium.net/installation/',
        linuxPackages: {
            'apt-get': ['default-jdk'],
            dnf: ['java-25-openjdk-devel'],
            pacman: ['jdk25-openjdk'],
            zypper: ['java-25-openjdk-devel'],
            apk: ['openjdk25-jdk'],
        },
        brew: { name: 'temurin@25', cask: true },
        winget: { id: 'EclipseAdoptium.Temurin.25.JDK', note: WINGET_ADMIN_NOTE },
    },
    {
        id: 'go',
        name: 'Go',
        programs: ['go', 'gofmt'],
        versionArgs: ['version'],
        installGuide: 'https://go.dev/doc/install',
        linuxPackages: {
            'apt-get': ['golang-go'],
            dnf: ['golang'],
            pacman: ['go'],
            zypper: ['go'],
            apk: ['go'],
        },
        brew: { name: 'go' },
        winget: { id: 'GoLang.Go', note: WINGET_ADMIN_NOTE },
    },
    {
        id: 'rust',
        name: 'Rust',
        programs: ['rustc', 'cargo', 'rustup'],
        versionArgs: ['--version'],
        installGuide: 'https://rustup.rs/',
        winget: { id: 'Rustlang.Rustup' },
    },
    {
        id: 'docker',
        name: 'Docker',
        programs: ['docker'],
        versionArgs: ['--version'],
        installGuide: 'https://docs.docker.com/get-docker/',
        linuxPackages: {
            'apt-get': ['docker.io'],
            dnf: ['moby-engine'],
            pacman: ['docker'],
            zypper: ['docker'],
            apk: ['docker'],
        },
        brew: { name: 'docker-desktop', cask: true },
        winget: { id: 'Docker.DockerDesktop', note: DOCKER_DESKTOP_NOTE },
    },
    {
        id: 'xcode',
        name: 'Xcode',
        programs: ['xcodebuild'],
        versionArgs: ['-version'],
        platforms: ['darwin'],
        installGuide: 'https://apps.apple.com/app/xcode/id497799835',
        note: XCODE_NOTE,
    },
    {
        id: 'cocoapods',
        name: 'CocoaPods',
        programs: ['pod'],
        versionArgs: ['--version'],
        platforms: ['darwin'],
        installGuide: 'https://guides.cocoapods.org/using/getting-started.html',
        brew: { name: 'cocoapods' },
    },
    {
        id: 'android',
        name: 'Android SDK',
        programs: ['adb', 'sdkmanager', 'avdmanager'],
        versionArgs: ['--version'],
        installGuide: 'https://developer.android.com/tools/agents/android-cli',
        licenseUrl: 'https://developer.android.com/studio/terms',
    },
    {
        id: 'flutter',
        name: 'Flutter and Dart',
        programs: ['flutter', 'dart'],
        versionArgs: ['--version'],
        installGuide: 'https://docs.flutter.dev/install',
    },
    {
        id: 'ruby',
        name: 'Ruby',
        programs: ['ruby', 'gem', 'bundle'],
        versionArgs: ['--version'],
        installGuide: 'https://www.ruby-lang.org/en/documentation/installation/',
        linuxPackages: {
            'apt-get': ['ruby-full'],
            dnf: ['ruby', 'ruby-devel'],
            pacman: ['ruby'],
            zypper: ['ruby', 'ruby-devel'],
            apk: ['ruby', 'ruby-dev', 'ruby-bundler'],
        },
        brew: { name: 'ruby' },
        winget: { id: 'RubyInstallerTeam.RubyWithDevKit.4.0' },
    },
    {
        id: 'php',
        name: 'PHP',
        programs: ['php'],
        versionArgs: ['--version'],
        installGuide: 'https://www.php.net/manual/en/install.php',
        linuxPackages: {
            'apt-get': ['php-cli'],
            dnf: ['php-cli'],
            pacman: ['php'],
            zypper: ['php8-cli'],
            apk: ['php85'],
        },
        brew: { name: 'php' },
        winget: { id: 'PHP.PHP.8.6' },
    },
    {
        id: 'dotnet',
        name: '.NET SDK',
        programs: ['dotnet'],
        versionArgs: ['--version'],
        installGuide: 'https://dotnet.microsoft.com/download',
        linuxPackages: { apk: ['dotnet10-sdk'] },
        winget: { id: 'Microsoft.DotNet.SDK.10', note: WINGET_ADMIN_NOTE },
    },
];

export const MANAGED_TOOL_BY_ID = new Map<ManagedToolId, ToolCatalogEntry>(
    MANAGED_TOOLS.map(entry => [entry.id, entry])
);

export const SOURCE_CONTROL_PROGRAMS: Record<'git' | 'gh' | 'glab', readonly string[]> = {
    git: ['git'],
    gh: ['gh'],
    glab: ['glab'],
};

/** Parses a tool's version output, including Go's `go1.27.5` and Java's stderr `openjdk version "25.0.5.1"`. */
export function parseToolVersion(output: string): string | undefined {
    const line = output
        .split('\n')
        .map(text => text.trim())
        .find(Boolean);

    if (!line) return undefined;

    const goMatch = /\bgo(\d+(?:\.\d+)+(?:[-+][\w.]+)?)/.exec(line);
    if (goMatch) return goMatch[1];

    return /\bv?(\d+(?:\.\d+)+(?:[-+][\w.]+)?)/.exec(line)?.[1] ?? line.slice(0, 40);
}
