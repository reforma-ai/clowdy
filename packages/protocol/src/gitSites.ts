/**
 * The sites with repositories that Clowdy has no sign-in for and reads no pull requests of. It knows only their web addresses: where an SSH key is added and where a pull request starts.
 */
export type GitSiteId = 'bitbucket' | 'codeberg' | 'azure';

export const BITBUCKET_ORG = 'bitbucket.org';
export const CODEBERG_ORG = 'codeberg.org';
export const AZURE_DEVOPS = 'dev.azure.com';

/** The names Bitbucket and Azure DevOps take ssh at. */
export const BITBUCKET_SSH = 'ssh.bitbucket.org';
export const AZURE_DEVOPS_SSH = 'ssh.dev.azure.com';

const SITES = new Map<string, GitSiteId>([
    [BITBUCKET_ORG, 'bitbucket'],
    [CODEBERG_ORG, 'codeberg'],
    [AZURE_DEVOPS, 'azure'],
]);

/** The site at a hostname, as `GitHubRepo.host` has it. */
export const gitSiteOf = (host: string): GitSiteId | undefined => SITES.get(host.toLowerCase());

/** The web host and path of a repository at a host its site takes ssh at, so both addresses name one repository. Any other host and path are given back as they are. */
export function siteWebAddress(host: string, path: string): { host: string; path: string } {
    const lower = host.toLowerCase();
    if (lower === BITBUCKET_SSH) return { host: BITBUCKET_ORG, path };

    const [, organization, project, repository] =
        (lower === AZURE_DEVOPS_SSH && /^\/*v3\/([^/]+)\/([^/]+)\/([^/]+)\/*$/.exec(path)) || [];

    return repository ? { host: AZURE_DEVOPS, path: `${organization}/${project}/_git/${repository}` } : { host, path };
}
