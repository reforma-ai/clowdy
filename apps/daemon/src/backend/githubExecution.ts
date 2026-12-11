import { readFileSync, statSync } from 'node:fs';

import { GitHubInstallationIssuer } from './githubIssuer';
import { BackendError } from './store';

import type { BackendGitHubOperation, BackendPrincipal } from '@clowdy/protocol';
import type { BackendGitHub } from './github';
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
/**
 * A machine-channel implementation must expose only built-in Git operations, never arbitrary shell execution.
 * Credentials travel only over its authenticated private execution channel, never durable messages or results.
 * Reuse GitHubGitTransport's one-shot credential helper and config isolation on the execution machine.
 */
export interface TeamGitMachineExecutor {
    git(
        input: {
            machineId: string;
            repository: string;
            operation: Exclude<BackendGitHubOperation, 'create_pull_request'>;
        },
        token: string
    ): Promise<void>;
}
export function executeTeamGit(
    github: BackendGitHub,
    issuer: GitHubInstallationIssuer,
    worker: BackendPrincipal,
    authorization: string,
    executor: TeamGitMachineExecutor
): Promise<void> {
    if (worker.kind !== 'worker') throw new BackendError('forbidden');
    return github.execute(worker, authorization, issuer, (token, context) => {
        if (context.operation === 'create_pull_request' || context.operation === 'delete_branch')
            throw new BackendError('invalid');
        return executor.git(
            { machineId: worker.machineId, repository: context.repository, operation: context.operation },
            token
        );
    });
}
