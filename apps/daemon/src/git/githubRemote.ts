import {
    AZURE_DEVOPS,
    AZURE_DEVOPS_SSH,
    BITBUCKET_ORG,
    BITBUCKET_SSH,
    gitSiteOf,
    siteWebAddress,
} from '@clowdy/protocol';

import type { GitHubRepo } from '@clowdy/protocol';

const HOST = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const NAME = /^[\w.-]+$/;

/** GitHub takes ssh on port 443 at this name; the repository is the one of `github.com`. */
const SSH_OVER_HTTPS_HOST = 'ssh.github.com';

/** What Azure DevOps has in a name besides: its projects often have a space. */
const AZURE_NAME = /^[\p{L}\p{N}_.-](?:[\p{L}\p{N}_ .-]*[\p{L}\p{N}_.-])?$/u;

/** The address `ssh` takes a repository at, from its web address: Bitbucket and Azure DevOps have another host for it. */
export function sshAddressOf({ host, owner, name }: GitHubRepo): string | undefined {
    const hostname = host.replace(/:\d+$/, '');
    if (hostname === BITBUCKET_ORG) return `git@${BITBUCKET_SSH}:${owner}/${name}.git`;
    if (hostname !== AZURE_DEVOPS) return `git@${hostname}:${owner}/${name}.git`;

    // A project's own repository may leave the project out of its address.
    const [, organization, project = name] = /^([^/]+)(?:\/([^/]+))?\/_git$/.exec(owner) ?? [];

    return organization
        ? `git@${AZURE_DEVOPS_SSH}:v3/${[organization, project, name].map(encodeURIComponent).join('/')}`
        : undefined;
}

/** The web address of a repository, with no credential. */
export function webAddressOf({ host, owner, name }: GitHubRepo, scheme: 'http' | 'https'): string {
    const path = [...owner.split('/'), name].map(encodeURIComponent).join('/');

    return `${scheme}://${host}/${path}${host === AZURE_DEVOPS ? '' : '.git'}`;
}

const decoded = (part: string): string => {
    try {
        return decodeURIComponent(part);
    } catch {
        return '';
    }
};

/** The repository a path names, including nested groups on unknown hosts. */
function repoAt(givenHost: string, givenPath: string): GitHubRepo | undefined {
    const { host, path } = siteWebAddress(givenHost, givenPath);
    const isAzure = host.toLowerCase() === AZURE_DEVOPS;
    if (host.toLowerCase() === AZURE_DEVOPS_SSH) return undefined;

    const parts = path
        .replace(/^\/+|\/+$/g, '')
        .split('/')
        .map(part => (isAzure ? decoded(part) : part));
    const lower = host.toLowerCase();
    const last = parts.pop();
    const name = last?.replace(/\.git$/i, '');
    if (
        !HOST.test(lower) ||
        !name ||
        parts.length === 0 ||
        (parts.length !== 1 && (lower === 'github.com' || lower === SSH_OVER_HTTPS_HOST)) ||
        [...parts, name].some(part => !(isAzure ? AZURE_NAME : NAME).test(part) || /^\.+$/.test(part))
    )
        return undefined;

    return { host: lower === SSH_OVER_HTTPS_HOST ? 'github.com' : lower, owner: parts.join('/'), name };
}

/**
 * The repository a git remote's address names, as `host/owner/name`, or nothing for an address that is not that (a path on the disk, a bare name, a path of fewer
 * than two parts). The forms are `https://[user[:token]@]host[:port]/owner/repo[.git]` (and `http`), `ssh://[user@]host[:port]/owner/repo[.git]` (and `git`), and the
 * short ssh form `[user@]host:owner/repo[.git]`. Nothing but the host, the owner and the name is kept: a credential in the address, or a port of ssh, goes no further than
 * this function, so none can reach a log, an answer, an error or a key. Web ports are kept, except the standard ports of GitHub.com and GitLab.com.
 */
export function parseRemote(address: string): GitHubRepo | undefined {
    const text = address.trim();

    // biome-ignore lint/suspicious/noControlCharactersInRegex: an address with a control character is refused
    if (text === '' || /[\s\x00-\x1f\x7f\\?#]/.test(text)) return undefined;

    const url = /^([a-z][a-z0-9+.-]*):\/\/([^/]*)\/(.*)$/i.exec(text);

    if (url) {
        const scheme = url[1]!.toLowerCase();

        if (!['https', 'http', 'ssh', 'git', 'git+ssh', 'ssh+git'].includes(scheme)) return undefined;

        const authority = url[2]!;
        const hostAndPort = /^([^:]+)(?::(\d+))?$/.exec(authority.slice(authority.lastIndexOf('@') + 1));

        if (!hostAndPort) return undefined;

        const web = scheme === 'https' || scheme === 'http';
        const repo = repoAt(hostAndPort[1]!, url[3]!);

        const port = hostAndPort[2];
        const defaultPort =
            (repo?.host === 'gitlab.com' || hostAndPort[1]!.toLowerCase() === 'github.com') &&
            ((scheme === 'https' && port === '443') || (scheme === 'http' && port === '80'));

        return repo && web && port !== undefined && !defaultPort ? { ...repo, host: `${repo.host}:${port}` } : repo;
    }

    // `[user@]host:owner/repo`: the host has no slash, and a single letter before the colon is a drive of Windows.
    const short = /^(?:[^@/:]+@)?([^@/:]{2,}):(?!\/)(.+)$/.exec(text);

    return short ? repoAt(short[1]!, short[2]!) : undefined;
}

/** Whether an effective remote address names a documented GitHub.com service. */
export function isGitHubComRemote(address: string): boolean {
    if (parseRemote(address)?.host !== 'github.com') return false;
    const text = address.trim();
    const url = /^([a-z][a-z0-9+.-]*):\/\/([^/]*)\//i.exec(text);
    if (!url) return /^(?:[^@/:]+@)?github\.com:/i.test(text);

    const scheme = url[1]!.toLowerCase();
    const authority = url[2]!.slice(url[2]!.lastIndexOf('@') + 1).toLowerCase();
    if (scheme === 'https') return authority === 'github.com' || authority === 'github.com:443';
    if (scheme === 'http') return authority === 'github.com' || authority === 'github.com:80';
    if (scheme === 'ssh' || scheme === 'git+ssh' || scheme === 'ssh+git')
        return authority === 'github.com' || authority === 'github.com:22' || authority === 'ssh.github.com:443';
    return false;
}

export function sameGitRepository(left: GitHubRepo | undefined, right: GitHubRepo | undefined): boolean {
    return !!left && !!right && left.host === right.host && left.owner === right.owner && left.name === right.name;
}

/** GitLab.com and the sites of `gitSiteOf` are known and never GitHub's; other nested paths cannot be used as GitHub owner/repository pairs. */
export function remoteAccess(repo: GitHubRepo): 'unsupported' | 'unknown_host' | undefined {
    if (repo.host === 'gitlab.com' || gitSiteOf(repo.host)) return 'unsupported';
    return repo.owner.includes('/') ? 'unknown_host' : undefined;
}
