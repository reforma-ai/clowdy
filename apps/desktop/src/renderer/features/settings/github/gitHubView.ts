import type { GitHubSetup, GitHubTool } from '@clowdy/protocol';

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

/**
 * The GitHub card's line: what `gh` is and who it is signed in as. A card whose prerequisite is missing says so, as a provider that needs a program to start does (`Needs Bun to
 * start`): it waits for Git, and its buttons are off.
 */
export function gitHubLine(setup: GitHubSetup): ToolLine {
    const { git, gh, signIn } = setup;

    if (!git.installed) return { text: 'Needs Git first', tone: 'warning' };
    if (!gh.installed) return { text: 'Not installed', tone: 'warning' };
    if (signIn?.status === 'signed-in') {
        return { text: signIn.login ? `Signed in as @${signIn.login}` : 'Signed in', tone: 'default' };
    }

    if (!signIn) return { text: 'Sign-in status unavailable', tone: 'muted' };
    if (signIn.status === 'signed-out') return { text: 'Not signed in', tone: 'warning', detail: signIn.detail };

    return { text: 'Could not tell who is signed in', tone: 'muted', detail: signIn.detail };
}

/** Whether `gh` is signed in: the sign-in button then reads Sign in again and is not the card's first action. */
export function isGitHubSignedIn(setup: GitHubSetup): boolean {
    return setup.signIn?.status === 'signed-in';
}
