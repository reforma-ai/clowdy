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
        [undefined, { git: true, gh: true, signedIn: true, app: true, installers: true }],
        ['no_gh', { git: true, gh: false, signedIn: false, app: true, installers: true }],
        ['not_signed_in', { git: true, gh: true, signedIn: false, app: false, installers: true }],
        ['no_git', { git: false, gh: true, signedIn: true, app: true, installers: true }],
        ['none', { git: false, gh: false, signedIn: false, app: true, installers: true }],
        ['no_installer', { git: true, gh: false, signedIn: false, app: true, installers: false }],
    ] as const)('is %s', (script, machine) => {
        expect(fixtureMachine(script)).toEqual(machine);
    });
});

describe('reading', () => {
    it('answers what the machine has, with the login only when gh is installed', async () => {
        const ready = await fixture().setup.read();

        expect(ready.git).toMatchObject({ installed: true, version: '2.49.0' });
        expect(ready.gh).toMatchObject({ installed: true, version: '2.98.0', name: 'GitHub CLI' });
        expect(ready.signIn).toMatchObject({ status: 'signed-in', login: 'dev' });

        const none = await fixture('none').setup.read();

        expect(none.signIn).toBeUndefined();
        expect(none.git).toMatchObject({ installed: false, canInstall: true, installCommand: 'brew install git' });
        expect(none.gh.version).toBeUndefined();
    });

    it('offers only the guide where the machine has no installer', async () => {
        const { gh } = await fixture('no_installer').setup.read();

        expect(gh.canInstall).toBeUndefined();
        expect(gh.installCommand).toBeUndefined();
        expect(gh.installGuide).toBe('https://github.com/cli/cli#installation');
    });

    it('cannot tell who is signed in when the script says the read cannot be asked', async () => {
        const { signIn } = await fixture('failed').setup.read();

        expect(signIn?.status).toBe('unknown');
        expect(signIn?.detail).toBeTruthy();
    });
});

describe('installing', () => {
    it('runs, says so while it does, and ends with the program there and the machine announced twice', async () => {
        const { setup, announce } = fixture('none');

        setup.install('git');

        expect(announce).toHaveBeenCalledTimes(1);
        expect((await setup.read()).git.maintenance).toMatchObject({ state: 'running', action: 'install' });

        await vi.advanceTimersByTimeAsync(FIXTURE_GITHUB_STEP_MS);

        const { git, gh } = await setup.read();

        expect(git.installed).toBe(true);
        expect(git.maintenance).toMatchObject({ state: 'done' });
        expect(gh.installed).toBe(false);
        expect(announce).toHaveBeenCalledTimes(2);
    });

    it('never ends when the page says so', async () => {
        const { setup } = fixture('no_gh', { install: 'running' });

        setup.install('gh');
        await vi.advanceTimersByTimeAsync(FIXTURE_GITHUB_STEP_MS * 10);

        expect((await setup.read()).gh.maintenance?.state).toBe('running');
    });

    it('fails with the installer’s words, keeps the program missing and lets it run again', async () => {
        const { setup } = fixture('no_gh', { install: 'failed' });

        setup.install('gh');
        await vi.advanceTimersByTimeAsync(FIXTURE_GITHUB_STEP_MS);

        const { gh } = await setup.read();

        expect(gh.installed).toBe(false);
        expect(gh.maintenance).toMatchObject({ state: 'failed', message: FIXTURE_GITHUB_INSTALL_FAILED_LINE });
        expect(() => setup.install('gh')).not.toThrow();
    });

    it('is refused as the daemon refuses it', () => {
        const { setup } = fixture('no_gh');

        expect(() => setup.install('git')).toThrowError(
            expect.objectContaining({ status: 400, message: 'Git is installed already' })
        );

        setup.install('gh');

        expect(() => setup.install('gh')).toThrowError(
            expect.objectContaining({ status: 409, message: 'GitHub CLI is being installed already' })
        );
        expect(() => fixture('no_installer').setup.install('gh')).toThrowError(
            expect.objectContaining({ status: 400, message: 'Clowdy has no installer for GitHub CLI on this machine' })
        );
    });
});

describe('signing in', () => {
    it('waits with the code and the link, then ends signed in', async () => {
        const { setup, announce } = fixture('not_signed_in');

        setup.signIn();

        const session = (await setup.read()).signInSession;

        expect(session).toMatchObject({ step: 'waiting', code: FIXTURE_GITHUB_CODE });
        expect(session?.url).toMatch(/^https:\/\//);
        expect(announce).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(FIXTURE_GITHUB_STEP_MS);

        const done = await setup.read();

        expect(done.signInSession?.step).toBe('done');
        expect(done.signIn).toMatchObject({ status: 'signed-in', login: 'dev' });
        expect(announce).toHaveBeenCalledTimes(2);
    });

    it('fails with the words of the program, and stays signed out', async () => {
        const { setup } = fixture('not_signed_in', { signin: 'failed' });

        setup.signIn();
        await vi.advanceTimersByTimeAsync(FIXTURE_GITHUB_STEP_MS);

        const read = await setup.read();

        expect(read.signInSession).toMatchObject({ step: 'failed', message: FIXTURE_GITHUB_SIGN_IN_FAILED_LINE });
        expect(read.signIn?.status).toBe('signed-out');
    });

    it('is cancelled, and a late end does not undo the cancel', async () => {
        const { setup } = fixture('not_signed_in');

        setup.signIn();
        setup.cancelSignIn();
        await vi.advanceTimersByTimeAsync(FIXTURE_GITHUB_STEP_MS * 2);

        const read = await setup.read();

        expect(read.signInSession?.step).toBe('cancelled');
        expect(read.signIn?.status).toBe('signed-out');
    });

    it('is refused without gh, and while one runs', () => {
        expect(() => fixture('no_gh').setup.signIn()).toThrowError(
            expect.objectContaining({ status: 400, message: 'GitHub CLI is not installed' })
        );

        const { setup } = fixture('not_signed_in', { signin: 'running' });

        setup.signIn();

        expect(() => setup.signIn()).toThrowError(
            expect.objectContaining({ status: 409, message: 'A sign-in to GitHub CLI is already running' })
        );
    });
});
