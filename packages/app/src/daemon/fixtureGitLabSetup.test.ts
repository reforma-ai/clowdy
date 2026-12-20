import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FIXTURE_PROJECT_ID } from './fixtureData';
import { FIXTURE_GITHUB_CODE, FIXTURE_GITHUB_STEP_MS } from './fixtureGitHubSetup';
import {
    FIXTURE_GITLAB_SELF_HOST,
    FIXTURE_GITLAB_SIGN_IN_FAILED_LINE,
    FIXTURE_GITLAB_SIGN_IN_URL,
    FixtureGitLab,
} from './fixtureGitLabSetup';
import { createFixtureTransport, fixtureOptions } from './fixtures';

import type { FixtureGitLabOptions } from './fixtureGitLabSetup';

function fixture(script: FixtureGitLabOptions = {}) {
    const announce = vi.fn();

    return { gitlab: new FixtureGitLab(script, announce), announce };
}

const done = () => vi.advanceTimersByTimeAsync(FIXTURE_GITHUB_STEP_MS + 10);

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
});

describe('the GitLab machine each page script sets up', () => {
    it('has glab signed in on GitLab.com and the self-managed host by default', async () => {
        const setup = await fixture().gitlab.read();

        expect(setup.glab).toMatchObject({ id: 'glab', name: 'GitLab CLI', installed: true, version: '1.117.0' });
        expect(setup.hosts).toEqual([
            expect.objectContaining({ host: 'gitlab.com', builtIn: true, signInMethod: 'device' }),
            expect.objectContaining({ host: FIXTURE_GITLAB_SELF_HOST, signInMethod: 'terminal' }),
        ]);
        expect(setup.hosts.map(host => host.signIn?.status)).toEqual(['signed-in', 'signed-in']);
    });

    it('has no glab, no login, no installer or no answer as the script says', async () => {
        const missing = await fixture({ gitlab: 'no_glab' }).gitlab.read();

        expect(missing.glab).toMatchObject({ installed: false, canInstall: true, installCommand: 'brew install glab' });
        expect(missing.hosts.every(host => host.signIn === undefined)).toBe(true);
        expect((await fixture({ gitlab: 'no_installer' }).gitlab.read()).glab).not.toHaveProperty('canInstall');
        expect(
            (await fixture({ gitlab: 'not_signed_in' }).gitlab.read()).hosts.map(host => host.signIn?.status)
        ).toEqual(['signed-out', 'signed-out']);
        expect((await fixture({ gitlab: 'failed' }).gitlab.read()).hosts[0]?.signIn?.status).toBe('unknown');
    });

    it('is what the page asks for with `&gitlab=` and `&forge=`, and nothing else', () => {
        expect(fixtureOptions('?fixtures=static&gitlab=no_glab&forge=gitlab_self')).toEqual({
            timeline: false,
            gitlab: 'no_glab',
            forge: 'gitlab_self',
        });
        expect(fixtureOptions('?fixtures=static&gitlab=bogus&forge=bitbucket')).toEqual({ timeline: false });
    });
});

describe('the GitLab commands', () => {
    it('installs glab, and refuses a second install', async () => {
        const { gitlab, announce } = fixture({ gitlab: 'no_glab' });

        gitlab.install();
        expect(() => gitlab.install()).toThrow('GitLab CLI is being installed already');
        expect((await gitlab.read()).glab.maintenance).toMatchObject({ state: 'running' });

        await done();

        expect((await gitlab.read()).glab).toMatchObject({ installed: true, maintenance: { state: 'done' } });
        expect(announce).toHaveBeenCalled();
    });

    it('signs in on GitLab.com with a one-time code', async () => {
        const { gitlab } = fixture({ gitlab: 'not_signed_in' });

        gitlab.signIn('gitlab.com');

        expect((await gitlab.read()).signInSession).toMatchObject({
            step: 'waiting',
            code: FIXTURE_GITHUB_CODE,
            url: FIXTURE_GITLAB_SIGN_IN_URL,
            host: 'gitlab.com',
        });

        await done();

        const setup = await gitlab.read();

        expect(setup.signInSession).toMatchObject({ step: 'done' });
        expect(setup.hosts[0]?.signIn).toMatchObject({ status: 'signed-in', login: 'dev' });
    });

    it('signs in on a self-managed host in a terminal, which can fail', async () => {
        const { gitlab } = fixture({ gitlab: 'not_signed_in', signin: 'failed' });

        gitlab.signIn(FIXTURE_GITLAB_SELF_HOST);

        expect((await gitlab.read()).terminalSignIn).toMatchObject({
            host: FIXTURE_GITLAB_SELF_HOST,
            maintenance: { state: 'running' },
        });

        await done();

        expect((await gitlab.read()).terminalSignIn?.maintenance).toMatchObject({
            state: 'failed',
            message: FIXTURE_GITLAB_SIGN_IN_FAILED_LINE,
        });
    });

    it('refuses a sign-in on a host that was not added, or without glab', () => {
        expect(() => fixture().gitlab.signIn('gitlab.other.dev')).toThrow('Add this GitLab host first');
        expect(() => fixture({ gitlab: 'no_glab' }).gitlab.signIn('gitlab.com')).toThrow('GitLab CLI is not installed');
    });

    it('adds a pasted address as its hostname, removes it, and refuses GitLab.com and GitHub', async () => {
        const { gitlab } = fixture();
        const added = await gitlab.addHost('https://Git.Example.com:8443/group/project');

        expect(added.hosts.map(host => host.host)).toEqual(['gitlab.com', FIXTURE_GITLAB_SELF_HOST, 'git.example.com']);
        expect(added.hosts[2]).toMatchObject({ signInMethod: 'terminal', signIn: { status: 'signed-out' } });

        const removed = await gitlab.removeHost('git.example.com');

        expect(removed.hosts.map(host => host.host)).toEqual(['gitlab.com', FIXTURE_GITLAB_SELF_HOST]);
        await expect(gitlab.addHost('github.com')).rejects.toMatchObject({ status: 400 });
        await expect(gitlab.addHost('not a host')).rejects.toMatchObject({ status: 400 });
        await expect(gitlab.removeHost('gitlab.com')).rejects.toMatchObject({ status: 400 });
    });
});

describe('GitLab through the fixture transport', () => {
    const place = { folderId: 'fld_car_rental' };

    it('answers the account of each host and publishes to a group', async () => {
        const transport = createFixtureTransport({ ...fixtureOptions('?fixtures=static&remote=no_origin') });

        expect(await transport.getGitLabAccount('gitlab.com')).toEqual({
            state: 'ready',
            host: 'gitlab.com',
            login: 'dev',
            groups: ['acme', 'acme/platform'],
        });
        expect(await transport.getGitLabAccount('gitlab.unknown.dev')).toEqual({
            state: 'not_signed_in',
            host: 'gitlab.unknown.dev',
        });
        expect(
            await createFixtureTransport(fixtureOptions('?fixtures=static&gitlab=no_glab')).getGitLabAccount(
                'gitlab.com'
            )
        ).toEqual({ state: 'no_gh', host: 'gitlab.com' });

        await expect(
            transport.publishGit(FIXTURE_PROJECT_ID, place, {
                name: 'car-rental',
                private: true,
                provider: 'gitlab',
                host: 'gitlab.com',
                namespace: 'nobody',
            })
        ).rejects.toMatchObject({ status: 400 });

        expect(
            await transport.publishGit(FIXTURE_PROJECT_ID, place, {
                name: 'car-rental',
                private: true,
                provider: 'gitlab',
                host: 'gitlab.com',
                namespace: 'acme/platform',
            })
        ).toEqual({
            url: 'https://gitlab.com/acme/platform/car-rental',
            remote: 'git@gitlab.com:acme/platform/car-rental.git',
            branch: 'main',
        });
    });

    it('answers merge requests for a repository on GitLab (`&forge=`)', async () => {
        const transport = createFixtureTransport(
            fixtureOptions('?fixtures=static&worktree&forge=gitlab_self&pr=draft')
        );
        const info = await transport.getGitPullRequest(FIXTURE_PROJECT_ID, { ...place, workspaceId: 'wks_ab12cd34' });

        expect(info).toMatchObject({
            isRepository: true,
            access: 'ready',
            provider: 'gitlab',
            gitLabCreate: true,
            repo: { host: FIXTURE_GITLAB_SELF_HOST, owner: 'acme', name: 'car-rental' },
            pullRequest: { number: 54, url: `https://${FIXTURE_GITLAB_SELF_HOST}/acme/car-rental/-/merge_requests/54` },
        });

        const history = await transport.getGitBranchPullRequests(
            FIXTURE_PROJECT_ID,
            'fld_car_rental',
            'clowdy/ab12cd34'
        );

        expect(history).toMatchObject({ provider: 'gitlab', access: 'ready' });
    });
});
