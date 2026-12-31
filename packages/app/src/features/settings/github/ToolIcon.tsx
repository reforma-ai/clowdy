import { Version } from '@clowdy/icons/14';
import { Github, Gitlab } from '@clowdy/icons/logo';

import type { GitHubToolId, GitLabTool } from '@clowdy/protocol';

/** The mark of a card: GitHub's own circle for `gh`, and sized for a muted circle badge for `glab` and `git`. */
export function ToolIcon({ tool, size }: { tool: GitHubToolId | GitLabTool['id']; size?: number }) {
    if (tool === 'gh') return <Github size={size ?? 24} />;
    if (tool === 'glab') return <Gitlab size={size ?? 16} />;

    return <Version size={size ?? 14} />;
}
