import { readFileSync, statSync } from 'node:fs';

import { GitHubInstallationIssuer } from './githubIssuer';

import type { GitHubApp } from '@clowdy/integrations';
import type { BackendStore } from './store';

function privateFile(path: string, what: string): string {
    const stat = statSync(path);
    if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0))
        throw new Error(`${what} must be a private file`);
    return readFileSync(path, 'utf8');
}

/** Trusted deployment configuration only; never accept a key path through a client request. */
export function configuredGitHubIssuer(store: BackendStore, env = process.env) {
    const appId = env.CLOWDY_BACKEND_GITHUB_APP_ID;
    const path = env.CLOWDY_BACKEND_GITHUB_PRIVATE_KEY;
    if (!appId && !path) return undefined;
    if (!appId || !path) throw new Error('GitHub App ID and private key file must be configured together');
    return new GitHubInstallationIssuer(store, appId, privateFile(path, 'GitHub App key'));
}

/**
 * What the App needs beside its key to be connected by administrators and to send events: its name in addresses, and the client and the secrets of its settings. Without them Git
 * works as before and the service is not offered.
 */
export function configuredGitHubApp(
    issuer: GitHubInstallationIssuer | undefined,
    env: Record<string, string | undefined> = process.env
): GitHubApp | undefined {
    const settings = [
        env.CLOWDY_BACKEND_GITHUB_APP_SLUG,
        env.CLOWDY_BACKEND_GITHUB_APP_CLIENT_ID,
        env.CLOWDY_BACKEND_GITHUB_APP_CLIENT_SECRET_FILE,
        env.CLOWDY_BACKEND_GITHUB_APP_WEBHOOK_SECRET_FILE,
    ];
    if (settings.every(value => !value)) return undefined;
    const [slug, clientId, clientSecret, webhookSecret] = settings;
    if (!issuer || !slug || !clientId || !clientSecret || !webhookSecret)
        throw new Error(
            'The name, client ID, client secret file and webhook secret file of the GitHub App must be configured together, with its ID and private key'
        );
    if (!/^[a-z\d]+(?:-[a-z\d]+)*$/.test(slug))
        throw new Error('The name of the GitHub App must be the one in its address');
    const secretOf = (path: string, what: string) => {
        const secret = privateFile(path, what).trim();
        if (!secret) throw new Error(`${what} is empty`);
        return secret;
    };
    return {
        id: issuer.id,
        slug,
        clientId,
        clientSecret: secretOf(clientSecret, 'GitHub App client secret'),
        webhookSecret: secretOf(webhookSecret, 'GitHub App webhook secret'),
        installation: id => issuer.installation(id),
        withToken: (access, use) => issuer.withConnectionToken(access, use),
    };
}
