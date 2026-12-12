import { readFileSync, statSync } from 'node:fs';

import { GitHubInstallationIssuer } from './githubIssuer';

import type { BackendStore } from './store';

/** Trusted deployment configuration only; never accept a key path through a client request. */
export function configuredGitHubIssuer(store: BackendStore, env = process.env) {
    const appId = env.CLOWDY_BACKEND_GITHUB_APP_ID;
    const path = env.CLOWDY_BACKEND_GITHUB_PRIVATE_KEY;
    if (!appId && !path) return undefined;
    if (!appId || !path) throw new Error('GitHub App ID and private key file must be configured together');
    const stat = statSync(path);
    if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0))
        throw new Error('GitHub App key must be a private file');
    return new GitHubInstallationIssuer(store, appId, readFileSync(path, 'utf8'));
}
