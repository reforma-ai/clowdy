import { Version } from '@clowdy/icons/14';
import { Github } from '@clowdy/icons/logo';

import type { GitHubToolId } from '@clowdy/protocol';

/** The mark of a card: GitHub's own for `gh`, the branch for Git, which has no logo in the pack. Both follow the text colour, as the providers' marks do. */
export function ToolIcon({ tool, size = 24 }: { tool: GitHubToolId; size?: number }) {
    return tool === 'gh' ? <Github size={size} /> : <Version size={size} />;
}
