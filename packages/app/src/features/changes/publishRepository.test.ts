import { describe, expect, it, vi } from 'vitest';

import { FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { TransportError } from '../../daemon/transport';
import { gitFactsOf } from './gitFacts';
import {
    accountWords,
    destinationAccountWords,
    destinationKey,
    destinationLabel,
    gitLabDestinations,
    isAfterCreation,
    leavesOrigin,
    MAX_REPOSITORY_NAME,
    publishRepository,
    publishRequestOf,
    repositoryNameOf,
    repositoryNameProblem,
} from './publishRepository';

describe('repositoryNameOf', () => {
    it('is the last part of the folder’s path', () => {
        expect(repositoryNameOf('/Users/dev/car-rental')).toBe('car-rental');
        expect(repositoryNameOf('/Users/dev/car-rental/')).toBe('car-rental');
        expect(repositoryNameOf('C:\\Users\\dev\\car-rental')).toBe('car-rental');
        expect(repositoryNameOf('car_rental.v2')).toBe('car_rental.v2');
    });

    it('turns spaces into dashes and drops what GitHub would not take', () => {
        expect(repositoryNameOf('/work/My Car Rental')).toBe('My-Car-Rental');
        expect(repositoryNameOf('/work/  two   spaces ')).toBe('two-spaces');
        expect(repositoryNameOf('/work/café (old)')).toBe('caf-old');
        expect(repositoryNameOf('/work/a@b#c')).toBe('abc');
    });

    it('is cut to the longest name GitHub takes', () => {
        expect(repositoryNameOf(`/work/${'a'.repeat(150)}`)).toBe('a'.repeat(MAX_REPOSITORY_NAME));
    });

    it('is empty for a folder with nothing left of its name, and for the names GitHub refuses', () => {
        expect(repositoryNameOf('/work/☃')).toBe('');
        expect(repositoryNameOf('/work/..')).toBe('');
        expect(repositoryNameOf('/')).toBe('');
        expect(repositoryNameOf('')).toBe('');
    });
});

describe('repositoryNameProblem', () => {
    it('says nothing of a name GitHub takes', () => {
        for (const name of ['car-rental', 'a', 'a.b_c-D9', '.github', ' padded ', 'a'.repeat(100)])
            expect(repositoryNameProblem(name)).toBeUndefined();
    });

    it('says in a few words why it would not', () => {
        expect(repositoryNameProblem('')).toBe('Enter a name');
        expect(repositoryNameProblem('  ')).toBe('Enter a name');
        expect(repositoryNameProblem('.')).toBe('Use a name other than . or ..');
        expect(repositoryNameProblem('..')).toBe('Use a name other than . or ..');
        expect(repositoryNameProblem('a'.repeat(101))).toBe('Use at most 100 characters');
        expect(repositoryNameProblem('car rental')).toBe('Use letters, digits, dots, dashes and underscores');
        expect(repositoryNameProblem('car/rental')).toBe('Use letters, digits, dots, dashes and underscores');
    });
});

describe('accountWords and isAfterCreation', () => {
    it('writes the account as GitHub Desktop does', () => {
        expect(accountWords('dev')).toBe('@dev - GitHub.com');
    });

    it('knows the daemon’s line for a push that failed after the repository was made', () => {
        expect(isAfterCreation('Created dev/app on GitHub, but publishing the branch failed: no network')).toBe(true);
        expect(isAfterCreation('A repository named app already exists')).toBe(false);
    });

    it('knows a repository that was made and left as origin from one that was made and not connected', () => {
        expect(leavesOrigin('Created dev/app on GitHub, but publishing the branch failed: no network')).toBe(true);
        expect(
            leavesOrigin(
                'Created dev/app on GitHub (https://github.com/dev/app.git), but adding it as origin failed: An origin was added meanwhile, so the repository was not connected'
            )
        ).toBe(false);
        expect(leavesOrigin('A repository named app already exists')).toBe(false);
    });
});

describe('publish destinations', () => {
    const host = (name: string, signIn?: { status: 'signed-in' | 'signed-out' | 'unknown'; login?: string }) => ({
        host: name,
        signInMethod: 'terminal' as const,
        ...(signIn && { signIn: { checkedAt: 0, ...signIn } }),
    });

    it('lists the signed-in GitLab hosts in the setup’s order', () => {
        const setup = {
            glab: { id: 'glab' as const, name: 'GitLab CLI', installed: true, installGuide: '' },
            hosts: [
                host('gitlab.com', { status: 'signed-in', login: 'dev' }),
                host('a.example.com', { status: 'signed-out' }),
                host('b.example.com'),
                host('c.example.com', { status: 'unknown' }),
                host('gitlab.acme.dev', { status: 'signed-in', login: 'dana' }),
            ],
        };

        expect(gitLabDestinations(setup)).toEqual([
            { kind: 'gitlab', host: 'gitlab.com' },
            { kind: 'gitlab', host: 'gitlab.acme.dev' },
        ]);
    });

    it('names a destination by its host, and shows the account as GitHub Desktop does', () => {
        const self = { kind: 'gitlab', host: 'gitlab.acme.dev' } as const;

        expect(destinationLabel({ kind: 'gitlab', host: 'gitlab.com' })).toBe('GitLab.com');
        expect(destinationLabel({ kind: 'github' })).toBe('GitHub');
        expect(destinationLabel(self)).toBe('gitlab.acme.dev');
        expect(destinationKey({ kind: 'github' })).toBe('github');
        expect(destinationKey(self)).toBe('gitlab:gitlab.acme.dev');
        expect(destinationAccountWords({ kind: 'github' }, 'dev')).toBe('@dev - GitHub.com');
        expect(destinationAccountWords({ kind: 'gitlab', host: 'gitlab.com' }, 'dev')).toBe('@dev - GitLab.com');
        expect(destinationAccountWords(self, 'dana')).toBe('@dana - gitlab.acme.dev');
    });

    it('builds the GitHub request as it always was and the GitLab one with host and namespace', () => {
        const fields = { name: 'app', description: 'An app', private: false };

        expect(publishRequestOf({ kind: 'github' }, fields)).toEqual(fields);
        expect(publishRequestOf({ kind: 'github' }, { ...fields, group: 'acme' })).toEqual({
            ...fields,
            organization: 'acme',
        });
        expect(publishRequestOf({ kind: 'gitlab', host: 'gitlab.com' }, { name: 'app', private: true })).toEqual({
            name: 'app',
            private: true,
            provider: 'gitlab',
            host: 'gitlab.com',
        });
        expect(publishRequestOf({ kind: 'gitlab', host: 'gitlab.com' }, { ...fields, group: 'acme/x' })).toEqual({
            ...fields,
            provider: 'gitlab',
            host: 'gitlab.com',
            namespace: 'acme/x',
        });
    });
});

describe('publishRepository', () => {
    const key = { projectId: FIXTURE_PROJECT_ID, folderId: 'fld_car_rental' };

    it('asks the daemon for the place and reads the facts again whether it said yes or no', async () => {
        const transport = new FixtureTransport({ gitWrites: { remote: 'no_origin' } });
        const facts = gitFactsOf(transport).of(key);
        const refresh = vi.spyOn(gitFactsOf(transport), 'refreshFolder');
        const publish = vi.spyOn(transport, 'publishGit');

        const made = await publishRepository(facts, transport, { name: 'app', private: true });

        expect(made).toMatchObject({ remote: 'https://github.com/dev/app.git' });
        expect(publish).toHaveBeenCalledWith(key.projectId, { folderId: key.folderId }, { name: 'app', private: true });
        expect(refresh).toHaveBeenCalledTimes(1);

        publish.mockRejectedValue(new TransportError('The repository already has an origin', 409));
        await expect(publishRepository(facts, transport, { name: 'app', private: true })).rejects.toMatchObject({
            status: 409,
        });
        expect(refresh).toHaveBeenCalledTimes(2);
    });
});
