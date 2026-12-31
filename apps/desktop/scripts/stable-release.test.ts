import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { desktopRelease } from './stable-release';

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

    function request(): void {
        file(
            `.clowdy/releases/${source}.json`,
            JSON.stringify({
                source,
                desktop: { kind: 'shell', version: '0.1.19' },
                android: true,
                ios: false,
                notes: '',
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

        expect(approve(laterMain).split('\n').slice(1, 7)).toEqual([
            'approved=true',
            `source=${source}`,
            `desktop_source=${approvedShell}`,
            'desktop=shell',
            'android=true',
            'ios=false',
        ]);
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
