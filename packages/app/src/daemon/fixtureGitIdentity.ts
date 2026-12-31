import { TransportError } from './transport';

import type { GitIdentity, GitIdentitySetup } from '@clowdy/protocol';

/** Whom the fixture's machine commits as (the page's `&author=`), git's own setting without it: the connected GitHub account, the Clowdy account, nobody (`none`), or a daemon from before authors were shown (`old`). */
export type FixtureGitIdentityScript = 'github' | 'clowdy' | 'none' | 'old';

export const FIXTURE_GIT_IDENTITY_SCRIPTS: readonly FixtureGitIdentityScript[] = ['github', 'clowdy', 'none', 'old'];

const SETUPS: Record<'git' | Exclude<FixtureGitIdentityScript, 'old'>, GitIdentitySetup> = {
    git: { identity: { name: 'Dana Fox', email: 'dana@example.com' }, source: 'git' },
    github: { identity: { name: 'Dana Fox', email: '583231+dana@users.noreply.github.com' }, source: 'github' },
    clowdy: { identity: { name: 'Dana Fox', email: 'dana@example.com' }, source: 'clowdy' },
    none: {},
};

export class FixtureGitIdentity {
    readonly #isOld: boolean;
    #setup: GitIdentitySetup;

    constructor(script?: FixtureGitIdentityScript) {
        this.#isOld = script === 'old';
        this.#setup = SETUPS[script === undefined || script === 'old' ? 'git' : script];
    }

    read(): GitIdentitySetup {
        if (this.#isOld) throw new TransportError('GET /v1/git-identity is not served on this socket', 501);
        return this.#setup;
    }

    save(identity: GitIdentity): GitIdentitySetup {
        if (!identity.email.includes('@')) throw new TransportError('Enter a valid email address', 400);
        this.#setup = { identity: { ...identity }, source: 'git' };
        return this.#setup;
    }
}
