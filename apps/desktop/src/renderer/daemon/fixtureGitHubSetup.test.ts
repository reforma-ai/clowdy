import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    FIXTURE_GITHUB_CODE,
    FIXTURE_GITHUB_INSTALL_FAILED_LINE,
    FIXTURE_GITHUB_SIGN_IN_FAILED_LINE,
    FIXTURE_GITHUB_STEP_MS,
    FixtureGitHubSetup,
    fixtureMachine,
} from './fixtureGitHubSetup';

import type { FixtureGitHubSetupOptions } from './fixtureGitHubSetup';
import type { FixtureGitHubScript } from './fixtureGitPublish';

function fixture(
    github?: Exclude<FixtureGitHubScript, 'ready'>,
    script: Omit<FixtureGitHubSetupOptions, 'github'> = {}
) {
    const announce = vi.fn();
    const setup = new FixtureGitHubSetup(fixtureMachine(github), { github, ...script }, announce);

    return { setup, announce };
}

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
});

describe('the machine each page script sets up', () => {
    it.each([
        [undefined, { git: true, signedIn: true, installers: true }],
        ['not_signed_in', { git: true, signedIn: false, installers: true }],
        ['not_signed_in', { git: true, signedIn: false, installers: true }],
        ['no_git', { git: false, signedIn: true, installers: true }],
        ['none', { git: false, signedIn: true, installers: true }],
        ['no_installer', { git: true, signedIn: true, installers: false }],
    ] as const)('is %s', (script, machine) => {
        expect(fixtureMachine(script)).toEqual(machine);
    });
});

describe('Git installation', () => {
    it('installs Git and announces completion', async () => {
        const { setup, announce } = fixture('no_git');
        setup.install('git');
        expect((await setup.read()).git.maintenance?.state).toBe('running');
        await vi.advanceTimersByTimeAsync(FIXTURE_GITHUB_STEP_MS);
        expect((await setup.read()).git).toMatchObject({ installed: true, maintenance: { state: 'done' } });
        expect(announce).toHaveBeenCalledTimes(2);
    });
    it('keeps Git missing after an installer failure', async () => {
        const { setup } = fixture('no_git', { install: 'failed' });
        setup.install('git');
        await vi.advanceTimersByTimeAsync(FIXTURE_GITHUB_STEP_MS);
        expect((await setup.read()).git).toMatchObject({ installed: false, maintenance: { state: 'failed' } });
    });
});
