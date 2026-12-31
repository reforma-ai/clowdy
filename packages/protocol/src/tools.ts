import type { AgentMaintenance } from './agents';
import type { MessageDescriptor } from './messages';

/**
 * Developer tools the daemon discovers and installs for the user's account (`GET /v1/tools`, `POST /v1/tools/install`, `POST /v1/tools/ignore`).
 * `git`, `gh` and `glab` delegate to `GitHubSetupService` and `GitLabSetupService`, so an install has one job wherever it was started.
 */
export const DEVICE_TOOL_IDS = [
    'node',
    'bun',
    'pnpm',
    'python',
    'uv',
    'ripgrep',
    'jq',
    'java',
    'go',
    'rust',
    'docker',
    'xcode',
    'cocoapods',
    'android',
    'flutter',
    'ruby',
    'php',
    'dotnet',
    'git',
    'gh',
    'glab',
] as const;

export type DeviceToolId = (typeof DEVICE_TOOL_IDS)[number];

/** One developer tool in the device catalog, as found on the machine the daemon runs on. A tool its system cannot have (Xcode outside macOS) is not listed. */
export interface DeviceTool {
    id: DeviceToolId;
    name: string;
    /** The programs it brings, to match `missingProgram` (`node`, `npm`, `npx`). */
    programs: string[];
    required?: true;
    installed: boolean;
    version?: string;
    ignored?: true;
    canInstall?: boolean;
    installCommand?: string;
    installGuide: string;
    /** What to know before the press, such as license terms or admin rights. */
    note?: string;
    noteMessage?: MessageDescriptor;
    /** Terms the installer accepts for the person without asking: the app asks before it sends the install. */
    licenseUrl?: string;
    maintenance?: AgentMaintenance;
}

/** The answer of `GET /v1/tools`. */
export interface DeviceTools {
    tools: DeviceTool[];
}

/** The body of `POST /v1/tools/install`. */
export interface DeviceToolInstallRequest {
    tool: DeviceToolId;
    /** The person accepted the terms at the tool's `licenseUrl`. Sent only for a tool that has one: an older device refuses a field it does not know. */
    licenseAccepted?: true;
}

/** The body of `POST /v1/tools/ignore`. */
export interface DeviceToolIgnoreRequest {
    tool: DeviceToolId;
    ignored: boolean;
}
