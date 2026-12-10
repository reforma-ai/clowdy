/**
 * The words of the site a repository's pull requests are on. GitHub has pull requests (`PR #12`) and GitHub CLI; GitLab has merge requests (`MR !12`) and GitLab CLI. The answers of the
 * daemon say which with `provider: 'gitlab'` (`GitPullRequestInfo`, `GitBranchPullRequests`); absent is GitHub. A self-managed GitLab host can have any name, so the words never follow the host.
 */
export interface ForgeWords {
    /** `GitHub`, `GitLab`. */
    site: string;
    /** `GitHub CLI`, `GitLab CLI`. */
    cli: string;
    /** `pull request`, `merge request`. */
    request: string;
    /** `Pull request`, `Merge request`. */
    Request: string;
    /** `PR`, `MR`. */
    short: string;
    /** `#12`, `!12`: how the site writes a number. */
    reference: (number: number) => string;
}

const GITHUB: ForgeWords = {
    site: 'GitHub',
    cli: 'GitHub CLI',
    request: 'pull request',
    Request: 'Pull request',
    short: 'PR',
    reference: number => `#${number}`,
};

const GITLAB: ForgeWords = {
    site: 'GitLab',
    cli: 'GitLab CLI',
    request: 'merge request',
    Request: 'Merge request',
    short: 'MR',
    reference: number => `!${number}`,
};

/** The words for the daemon's `provider` of a repository. */
export function forgeWords(provider: 'gitlab' | undefined): ForgeWords {
    return provider === 'gitlab' ? GITLAB : GITHUB;
}
