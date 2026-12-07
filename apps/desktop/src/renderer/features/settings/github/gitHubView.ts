import type { GitHubTool } from '@clowdy/protocol';

/** What a card says of its program on one line, in the tone a provider's account line uses. `detail` is the daemon's reason, for a note under the row. */
export interface ToolLine {
    text: string;
    tone: 'default' | 'muted' | 'warning';
    detail?: string;
}

/** The Git card's line: it is drawn only while Git is missing, and says what a provider's card says of a program that is not installed. */
export function gitLine(git: GitHubTool): ToolLine {
    return git.installed ? { text: 'Installed', tone: 'default' } : { text: 'Not installed', tone: 'warning' };
}
