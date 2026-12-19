import { type FolderGit, repositoryLink } from '../openWith/openTarget';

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
    request: 'PR',
    Request: 'PR',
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

/** The short name of a pull request: `PR #12`, or `MR !12` on GitLab. */
export function pullRequestNumber(number: number, provider?: 'gitlab'): string {
    const words = forgeWords(provider);
    return `${words.short} ${words.reference(number)}`;
}

export interface RemoteRepository {
    url: string;
    provider?: 'GitHub' | 'GitLab';
}

/** Resolves the browser repository URL and known hosting provider (`GitHub` / `GitLab`) from folder git facts. */
export function resolveRemoteRepository(
    git: FolderGit | undefined,
    providerHint: 'gitlab' | undefined
): RemoteRepository | undefined {
    const url = repositoryLink(git);
    if (!url) return undefined;
    const host = new URL(url).hostname;
    const provider =
        providerHint === 'gitlab'
            ? 'GitLab'
            : host === 'github.com'
              ? 'GitHub'
              : host === 'gitlab.com'
                ? 'GitLab'
                : undefined;
    return { url, provider };
}

/** Builds a commit URL for known GitHub / GitLab hosts when a repository remote URL exists. */
export function commitWebUrl(
    repository: RemoteRepository | undefined,
    sha: string
): { url: string; provider: 'GitHub' | 'GitLab' } | undefined {
    const provider = repository?.provider;
    if (!repository || !provider) return undefined;
    return {
        url: provider === 'GitLab' ? `${repository.url}/-/commit/${sha}` : `${repository.url}/commit/${sha}`,
        provider,
    };
}
