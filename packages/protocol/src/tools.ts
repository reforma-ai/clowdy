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
    'git',
    'gh',
    'glab',
] as const;

export type DeviceToolId = (typeof DEVICE_TOOL_IDS)[number];

/** One developer tool in the device catalog, as found on the machine the daemon runs on. */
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
    maintenance?: AgentMaintenance;
}

/** The answer of `GET /v1/tools`. */
export interface DeviceTools {
    tools: DeviceTool[];
}

/** The body of `POST /v1/tools/install`. */
export interface DeviceToolInstallRequest {
    tool: DeviceToolId;
}

/** The body of `POST /v1/tools/ignore`. */
export interface DeviceToolIgnoreRequest {
    tool: DeviceToolId;
    ignored: boolean;
}
