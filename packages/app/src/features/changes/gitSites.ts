import { type GitHubRepo, type GitSiteId, gitSiteOf, type SshKeyType } from '@clowdy/protocol';

/** What the app knows of a site it has no sign-in for: where a key is added and where a pull request starts. */
export interface GitSite {
    id: GitSiteId;
    name: string;
    /** The page of the account's SSH keys. */
    keysUrl: (repo: GitHubRepo) => string;
    /** The only type of key the site takes. */
    keyType?: SshKeyType;
    /** The form of a new pull request. Without a base the site chooses the target. */
    pullRequestUrl: (repo: GitHubRepo, branch: string, base?: string) => string;
}

const pathOf = (...parts: string[]) =>
    parts
        .flatMap(part => part.split('/'))
        .map(encodeURIComponent)
        .join('/');

const SITES: Record<GitSiteId, GitSite> = {
    bitbucket: {
        id: 'bitbucket',
        name: 'Bitbucket',
        keysUrl: () => 'https://bitbucket.org/account/settings/ssh-keys/',
        pullRequestUrl: ({ owner, name }, source, dest) =>
            `https://bitbucket.org/${pathOf(owner, name)}/pull-requests/new?${new URLSearchParams({ source, ...(dest ? { dest } : { t: '1' }) })}`,
    },
    codeberg: {
        id: 'codeberg',
        name: 'Codeberg',
        keysUrl: () => 'https://codeberg.org/user/settings/keys',
        // Its path takes a branch name with the slashes as they are.
        pullRequestUrl: ({ owner, name }, branch, base) =>
            `https://codeberg.org/${pathOf(owner, name)}/compare/${base ? `${pathOf(base)}...` : ''}${pathOf(branch)}`,
    },
    azure: {
        id: 'azure',
        name: 'Azure DevOps',
        keysUrl: ({ owner }) => `https://dev.azure.com/${pathOf(owner.split('/')[0]!)}/_usersSettings/keys`,
        keyType: 'rsa',
        pullRequestUrl: ({ owner, name }, sourceRef, targetRef) =>
            `https://dev.azure.com/${pathOf(owner, name)}/pullrequestcreate?${new URLSearchParams({ sourceRef, ...(targetRef && { targetRef }) })}`,
    },
};

export function siteOf(repo: GitHubRepo | undefined): GitSite | undefined {
    const id = repo && gitSiteOf(repo.host);

    return id && SITES[id];
}
