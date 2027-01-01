import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import {
    CLOUD_DEPLOYED_TAG,
    cloudSelection,
    desktopRelease,
    lockfileChangedBeyondDesktopVersion,
} from './stable-release';

describe('Desktop Stable delivery', () => {
    test.each([
        [false, false, { kind: 'none' }],
        [false, true, { kind: 'ota' }],
        [true, true, { kind: 'shell', version: '0.1.19' }],
    ] as const)('chooses the artifact for shell changed %s and bundle changed %s', (shell, bundle, expected) => {
        expect(desktopRelease('0.1.18', '0.1.18', shell, bundle)).toEqual(expected);
    });

    test('leaves the shell version alone when the tested snapshot predates an already published shell', () => {
        expect(() => desktopRelease('0.1.19', '0.1.18', true, true)).toThrow(/predates shell 0\.1\.19/);
    });

    test('ignores desktop-only version bumps in bun.lock for mobile and cloud inputs', () => {
        const before = `{\n    "apps/desktop": {\n      "name": "@clowdy/desktop",\n      "version": "0.1.18",\n    },\n    "packages/lib": {\n      "version": "0.0.1",\n    },\n}\n`;
        const bumped = before.replace('"0.1.18"', '"0.1.19"');
        const depChanged = bumped.replace('"0.0.1"', '"0.0.2"');

        expect(lockfileChangedBeyondDesktopVersion(before, bumped)).toBe(false);
        expect(lockfileChangedBeyondDesktopVersion(before, depChanged)).toBe(true);
        expect(lockfileChangedBeyondDesktopVersion(undefined, before)).toBe(true);
    });
});

describe('Stable release approval', () => {
    const script = fileURLToPath(new URL('./stable-release.ts', import.meta.url));
    const desktop = 'apps/desktop/package.json';
    let directory: string;
    let source: string;

    function git(...args: string[]): string {
        return execFileSync('git', args, {
            cwd: directory,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
        }).trim();
    }

    function file(name: string, contents: string): void {
        mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
        writeFileSync(path.join(directory, name), contents);
    }

    function commit(message: string): string {
        git('add', '.');
        git('-c', 'commit.gpgsign=false', 'commit', '-m', message);
        return git('rev-parse', 'HEAD');
    }

    function approve(before: string): string {
        return execFileSync('bun', [script, 'approved'], {
            cwd: directory,
            encoding: 'utf8',
            env: {
                ...process.env,
                GIT_DIR: path.join(directory, '.git'),
                GIT_WORK_TREE: directory,
                GITHUB_OUTPUT: '',
                RELEASE_BEFORE: before,
                GITHUB_SHA: git('rev-parse', 'HEAD'),
            },
            stdio: ['ignore', 'pipe', 'pipe'],
        });
    }

    function prepare(env: Record<string, string> = {}): string {
        return execFileSync('bun', [script, 'prepare'], {
            cwd: directory,
            encoding: 'utf8',
            env: {
                ...process.env,
                GIT_DIR: path.join(directory, '.git'),
                GIT_WORK_TREE: directory,
                GITHUB_OUTPUT: '',
                GITHUB_STEP_SUMMARY: '',
                RELEASE_SOURCE: source,
                GITHUB_SHA: git('rev-parse', 'HEAD'),
                ...env,
            },
            stdio: ['ignore', 'pipe', 'pipe'],
        });
    }

    function request(overrides: Record<string, unknown> = {}): void {
        file(
            `.clowdy/releases/${source}.json`,
            JSON.stringify({
                source,
                desktop: { kind: 'shell', version: '0.1.19' },
                android: true,
                ios: false,
                notes: '',
                ...overrides,
            })
        );
    }

    function lock(version: string): void {
        file(
            'bun.lock',
            `{\n    "apps/desktop": {\n      "name": "@clowdy/desktop",\n      "version": "${version}",\n    },\n}\n`
        );
    }

    beforeEach(() => {
        directory = mkdtempSync(path.join(tmpdir(), 'clowdy-stable-test-'));
        git('init', '-b', 'main');
        git('config', 'user.name', 'Test');
        git('config', 'user.email', 'test@example.com');
        file(desktop, JSON.stringify({ version: '0.1.18', name: 'desktop' }));
        lock('0.1.18');
        source = commit('Existing main');
    });

    afterEach(() => rmSync(directory, { recursive: true, force: true }));

    test('publishes the reviewed snapshot even after main advances', () => {
        git('checkout', '-b', 'approve');
        request();
        file(desktop, JSON.stringify({ version: '0.1.19', name: 'desktop' }));
        lock('0.1.19');
        const approvedShell = commit('Prepare release');
        git('checkout', 'main');
        file('feature.txt', 'Later feature');
        const laterMain = commit('Add another feature');
        git('merge', '--no-ff', 'approve');

        expect(approve(laterMain).split('\n').slice(1, 8)).toEqual([
            'approved=true',
            `source=${source}`,
            `desktop_source=${approvedShell}`,
            'desktop=shell',
            'cloud=true',
            'android=true',
            'ios=false',
        ]);
    });

    test('respects explicit cloud=false in an approved changeset', () => {
        git('checkout', '-b', 'approve');
        request({ desktop: { kind: 'ota' }, cloud: false, android: false });
        commit('Prepare desktop-only OTA release');
        git('checkout', 'main');
        git('merge', '--no-ff', 'approve');

        expect(approve(source).split('\n').slice(1, 8)).toEqual([
            'approved=true',
            `source=${source}`,
            `desktop_source=${source}`,
            'desktop=ota',
            'cloud=false',
            'android=false',
            'ios=false',
        ]);
    });

    test('approves a Cloud-only changeset when desktop, android, and ios are unchanged', () => {
        git('checkout', '-b', 'approve');
        request({ desktop: { kind: 'none' }, cloud: true, android: false, ios: false });
        commit('Prepare cloud-only release');
        git('checkout', 'main');
        git('merge', '--no-ff', 'approve');

        expect(approve(source).split('\n').slice(1, 8)).toEqual([
            'approved=true',
            `source=${source}`,
            `desktop_source=${source}`,
            'desktop=none',
            'cloud=true',
            'android=false',
            'ios=false',
        ]);
    });

    test('tracks Cloud deployments with cloud-deployed tag instead of desktop baseline', async () => {
        git('tag', CLOUD_DEPLOYED_TAG, source);
        file('.github/workflows/deploy-alpha-backend.yml', 'name: Deploy alpha backend\n');
        const workflowCommit = commit('Update cloud workflow');

        // Cloud-only change is detected from cloud-deployed, even if desktop baseline moved ahead.
        expect(await cloudSelection(workflowCommit, workflowCommit, directory)).toEqual({
            publish: true,
            explanation: 'Deploy to cloud.clowdy.app',
            baseline: source,
        });

        // Once Cloud deploys and advances cloud-deployed, the same commit is no longer pending.
        git('tag', '-f', CLOUD_DEPLOYED_TAG, workflowCommit);
        expect(await cloudSelection(source, workflowCommit, directory)).toEqual({
            publish: false,
            explanation: 'Already deployed',
            baseline: workflowCommit,
        });

        // Desktop-only shell version bump in bun.lock does not trigger a Cloud deploy.
        file(desktop, JSON.stringify({ version: '0.1.19', name: 'desktop' }));
        lock('0.1.19');
        const shellBump = commit('Bump desktop shell version');
        expect(await cloudSelection(workflowCommit, shellBump, directory)).toEqual({
            publish: false,
            explanation: 'Inputs unchanged',
            baseline: workflowCommit,
        });

        // An older pinned source does not downgrade a newer deployed Cloud revision.
        expect(await cloudSelection(source, source, directory)).toEqual({
            publish: false,
            explanation: 'Newer revision already deployed',
            baseline: workflowCommit,
        });
    });

    test('skips an already approved source quietly during automatic preparation', () => {
        git('checkout', '-b', 'approve');
        request({ desktop: { kind: 'ota' }, cloud: true, android: false });
        commit('Prepare release');
        git('checkout', 'main');
        git('merge', '--no-ff', 'approve');

        expect(prepare({ RELEASE_AUTO: 'true' }).trim()).toBe(
            `changes=false\nalready_approved=true\nrequest=.clowdy/releases/${source}.json`
        );
        expect(() => prepare()).toThrow(/already approved/);
    });

    test('rejects an approval that changes packaged code', () => {
        git('checkout', '-b', 'approve');
        request();
        file(desktop, JSON.stringify({ version: '0.1.19', name: 'desktop' }));
        file('feature.txt', 'Unreviewed addition');
        commit('Prepare release');
        git('checkout', 'main');
        git('merge', '--no-ff', 'approve');

        expect(() => approve(source)).toThrow(/changes more than release metadata/);
    });

    test('keeps a regular main commit out of Stable', () => {
        file('feature.txt', 'Later feature');
        commit('Add another feature');

        expect(approve(source)).toBe('approved=false\n');
    });

    test('does not approve a release changeset that was pushed directly', () => {
        request();
        file(desktop, JSON.stringify({ version: '0.1.19', name: 'desktop' }));
        commit('Prepare release');

        expect(() => approve(source)).toThrow(/Merge the Stable release PR/);
    });
});
