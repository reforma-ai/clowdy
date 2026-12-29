import { AZURE_DEVOPS, gitSiteOf, repositoryIdentityOf } from '@clowdy/protocol';

import { gitRead } from '../domain/git';
import { isRemoteGitUrl } from '../workspace-provisioning/gitRemote';
import { parseRemote, sshAddressOf, webAddressOf } from './githubRemote';
import { checkGitWrite, runGitWrite } from './remote';

import type { WriteEnvironment } from './writeEnv';

const TIMEOUT_MS = 10_000;

/** The repository of an address of this computer, which may have a login in it. */
export function localRepositoryIdentity(address: string): string | undefined {
    const url = address.replace(/^(https:\/\/)[^/?#]*@/i, '$1');
    return isRemoteGitUrl(url) ? repositoryIdentityOf(url) : undefined;
}

/** Hosts that take both HTTPS and SSH at an address that follows from the other one. A self-hosted server may take SSH anywhere. */
const takesBoth = (host: string) =>
    ['github.com', 'gitlab.com', AZURE_DEVOPS].includes(host) || Boolean(gitSiteOf(host));

const LOGIN = /^(https:\/\/)([^/?#]*@)/i;

/** The new address as the clone can use it: by the protocol it has used, since its user is signed in for that one, and with the login of its old address on the same host. */
export function addressLike(current: string, next: string): string {
    const address = addressInProtocolOf(current, next);
    const login = LOGIN.exec(current)?.[2];
    const isSameHost = () => new URL(current).host === new URL(address).host;
    return login && /^https:/i.test(address) && isSameHost() ? address.replace(/^https:\/\//i, `$&${login}`) : address;
}

function addressInProtocolOf(current: string, next: string): string {
    const isWeb = (address: string) => /^https?:\/\//i.test(address);
    const repo = parseRemote(next);
    if (isWeb(current) === isWeb(next) || !repo || !takesBoth(repo.host)) return next;
    return isWeb(current) ? webAddressOf(repo, 'https') : (sshAddressOf(repo) ?? next);
}

async function addressesOf(path: string, key: 'url' | 'pushurl'): Promise<string[]> {
    // Only what this repository says: an address from the user's own configuration is not of this clone.
    const read = await gitRead(path, ['config', '--local', '--get-all', `remote.origin.${key}`]);
    return read.ok ? read.stdout.split(/\r?\n/).filter(Boolean) : [];
}

/**
 * Points `origin` of a clone at `url` when it names one of the `former` repositories, and does nothing otherwise: an address the user chose is theirs. Files, branches and commits stay as
 * they are. A push address is changed by the same rule. Returns whether `origin` was changed.
 */
export async function switchOrigin(
    path: string,
    { url, former }: { url: string; former: ReadonlySet<string> },
    environment: WriteEnvironment,
    signal: AbortSignal
): Promise<boolean> {
    const isFormer = (address: string) => {
        const identity = localRepositoryIdentity(address);
        return identity !== undefined && former.has(identity);
    };
    const [current, ...others] = await addressesOf(path, 'url');
    if (!current || others.length > 0 || !isFormer(current)) return false;
    const pushes = await addressesOf(path, 'pushurl');
    const env = await environment.of(path, url);
    const set = async (args: string[]) =>
        checkGitWrite(
            await runGitWrite(path, ['remote', 'set-url', ...args], env, signal, TIMEOUT_MS),
            environment,
            'change of the remote',
            'change the remote'
        );
    // The push address goes first: if it fails, `origin` still names the former repository and the next look tries again.
    if (pushes.length === 1 && isFormer(pushes[0]!)) await set(['--push', 'origin', addressLike(pushes[0]!, url)]);
    await set(['origin', addressLike(current, url)]);
    return true;
}
