import { afterEach, expect, it, vi } from 'vitest';

import { FixtureGitHubSetup, fixtureMachine } from './fixtureGitHubSetup';
import { FixtureGitPublish } from './fixtureGitPublish';

afterEach(() => vi.useRealTimers());

it('cancellation prevents late authorization completion and disconnect clears local access', async () => {
    vi.useFakeTimers();
    const setup = new FixtureGitHubSetup(fixtureMachine('not_signed_in'), {}, () => {});
    setup.authorizeApp();
    expect((await setup.readApp()).authorization?.userCode).toBe('ABCD-1234');
    setup.cancelApp();
    await vi.runAllTimersAsync();
    expect(await setup.readApp()).toMatchObject({ connected: false, authorization: undefined });
    setup.authorizeApp();
    await vi.runAllTimersAsync();
    expect((await setup.readApp()).connected).toBe(true);
    setup.disconnectApp();
    expect((await setup.repositoryAccess('acme', 'car-rental')).state).toBe('login_required');
});

it.each(['create_required', 'grant_required'] as const)(
    'publish %s never connects a remote implicitly',
    async publish => {
        const fixture = new FixtureGitPublish({ publish });
        const onCreated = vi.fn();
        await expect(
            fixture.publish(
                { name: 'app', private: true },
                {
                    folderPath: '/app',
                    branch: 'main',
                    onCreated,
                }
            )
        ).rejects.toMatchObject({
            status: 409,
            details:
                publish === 'create_required'
                    ? {
                          reason: 'create_required',
                          owner: 'dev',
                          name: 'app',
                          createUrl: expect.stringContaining('github.com/new'),
                      }
                    : { github: 'grant_required', owner: 'dev', name: 'app' },
        });
        expect(onCreated).not.toHaveBeenCalled();
    }
);

it('adding another repository preserves previous grants and does not grant unrelated repositories', async () => {
    const setup = new FixtureGitHubSetup(fixtureMachine('ready'), {}, () => {});
    expect((await setup.repositoryAccess('acme', 'car-rental')).state).toBe('granted');
    expect((await setup.repositoryAccess('acme', 'second')).state).toBe('grant_required');
    setup.grantRepository('acme', 'second');
    expect((await setup.repositoryAccess('acme', 'second')).state).toBe('granted');
    expect((await setup.repositoryAccess('acme', 'car-rental')).state).toBe('granted');
    expect((await setup.repositoryAccess('other', 'secret')).state).toBe('grant_required');
});

it('switches only the chosen repository to the GitHub App, and back to Git and GitHub CLI', async () => {
    const setup = new FixtureGitHubSetup(fixtureMachine('ready'), {}, () => {});
    const modeOf = async (owner: string, name: string) => {
        const access = await setup.repositoryAccess(owner, name);
        return 'mode' in access ? access.mode : undefined;
    };
    expect(await modeOf('acme', 'second')).toBe('native');
    setup.setRepositoryMode('Acme', 'Second', 'app');
    expect(await setup.repositoryAccess('acme', 'second')).toMatchObject({ state: 'grant_required', mode: 'app' });
    expect(await modeOf('acme', 'third')).toBe('native');
    setup.setRepositoryMode('acme', 'second', 'native');
    expect(await modeOf('acme', 'second')).toBe('native');
});
