import { Version } from '@clowdy/icons/14';
import { Github, Gitlab } from '@clowdy/icons/logo';

import type { GitHubToolId, GitLabTool } from '@clowdy/protocol';

/** The mark of a card: GitHub's own for `gh`, GitLab's for `glab`, the branch for Git, which has no logo in the pack. They follow the text colour, as the providers' marks do. */
export function ToolIcon({ tool, size = 24 }: { tool: GitHubToolId | GitLabTool['id']; size?: number }) {
    if (tool === 'gh') return <Github size={size} />;
    if (tool === 'glab') return <Gitlab size={size} />;

    return <Version size={size} />;
}
