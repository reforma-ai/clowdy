import * as m from '@clowdy/i18n/messages';

import type { DeviceTool, DeviceToolId } from '@clowdy/protocol';

export interface DeveloperToolGroup {
    id: 'languages' | 'mobile' | 'package-managers' | 'source-control' | 'utilities';
    title: () => string;
    /** The tools in the order they are shown, whether installed or not, so a row keeps its place after an install. */
    tools: readonly DeviceToolId[];
}

/** The lists of the Developer tools page, by what the tools are for. */
export const DEVELOPER_TOOL_GROUPS: readonly DeveloperToolGroup[] = [
    {
        id: 'languages',
        title: m.desktop_tools_languages,
        tools: ['node', 'python', 'java', 'go', 'rust', 'dotnet', 'php', 'ruby'],
    },
    { id: 'mobile', title: m.desktop_tools_mobile, tools: ['xcode', 'cocoapods', 'android', 'flutter'] },
    { id: 'package-managers', title: m.desktop_tools_package_managers, tools: ['bun', 'pnpm', 'uv'] },
    { id: 'source-control', title: m.desktop_workspace_source_control, tools: ['git', 'gh', 'glab'] },
    { id: 'utilities', title: m.desktop_tools_utilities, tools: ['docker', 'ripgrep', 'jq'] },
];

const ORDER = DEVELOPER_TOOL_GROUPS.flatMap(group => group.tools);

/** A tool this version does not know, from a newer device, goes last. */
const rank = (tool: DeviceTool) => (ORDER.includes(tool.id) ? ORDER.indexOf(tool.id) : ORDER.length);

export function sortDeveloperTools(tools: readonly DeviceTool[]): DeviceTool[] {
    return [...tools].sort((a, b) => rank(a) - rank(b));
}

/** The groups that have a tool to show. A tool this version does not know is a utility. */
export function groupDeveloperTools(tools: readonly DeviceTool[]) {
    const sorted = sortDeveloperTools(tools);

    return DEVELOPER_TOOL_GROUPS.map(group => ({
        ...group,
        tools: sorted.filter(
            tool => group.tools.includes(tool.id) || (group.id === 'utilities' && !ORDER.includes(tool.id))
        ),
    })).filter(group => group.tools.length > 0);
}
