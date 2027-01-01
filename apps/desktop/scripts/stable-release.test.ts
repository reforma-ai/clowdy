import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import {
    CLOUD_DEPLOYED_TAG,
    cloudSelection,
    desktopRelease,
    lockfileChangedBeyondDesktopVersion,
    mobileSelection,
    mobileWebSelection,
    readRequest,
} from './stable-release';

vi.mock('./github', () => ({ downloadAsset: vi.fn() }));

import { downloadAsset } from './github';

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

    test('reads older changesets with mobile web publication disabled', () => {
        const request = { source: 'a'.repeat(40), desktop: { kind: 'ota' }, android: false, ios: false, notes: '' };
        expect(readRequest(JSON.stringify(request)).mobileWeb).toBe(false);
        expect(
            readRequest(JSON.stringify({ ...request, desktop: { kind: 'none' }, cloud: false, mobileWeb: true }))
                .mobileWeb
        ).toBe(true);
        expect(() => readRequest(JSON.stringify({ ...request, mobileWeb: 'true' }))).toThrow(/Invalid Stable/);
    });

    test('ignores mobile-only shell version bumps in unrelated lockfile inputs', () => {
        const before = `{
    "apps/mobile": {
      "name": "@clowdy/mobile",
      "version": "0.2.0",
    },
}
`;
        expect(lockfileChangedBeyondDesktopVersion(before, before.replace('0.2.0', '0.2.1'))).toBe(false);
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
        vi.mocked(downloadAsset).mockReset();
        directory = mkdtempSync(path.join(tmpdir(), 'clowdy-stable-test-'));
        git('init', '-b', 'main');
        git('config', 'user.name', 'Test');
        git('config', 'user.email', 'test@example.com');
        file('apps/mobile/package.json', JSON.stringify({ version: '0.2.0', name: 'mobile' }));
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

        expect(
            approve(laterMain)
                .split('\n')
                .filter(line => !line.startsWith('mobile_'))
                .slice(1, 8)
        ).toEqual([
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

        expect(
            approve(source)
                .split('\n')
                .filter(line => !line.startsWith('mobile_'))
                .slice(1, 8)
        ).toEqual([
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

        expect(
            approve(source)
                .split('\n')
                .filter(line => !line.startsWith('mobile_'))
                .slice(1, 8)
        ).toEqual([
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

    test('plans only native inputs and bumps the shell patch after native changes', async () => {
        const receipt = () => JSON.stringify({ versionCode: 1, revision: source, version: '0.2.0' });
        vi.mocked(downloadAsset).mockImplementation(async () => receipt());
        file('apps/mobile/src/App.tsx', 'web update');
        let head = commit('Change mobile web');
        expect(await mobileSelection(head, 'android', true, directory)).toMatchObject({ publish: false });
        file('apps/mobile/package.json', JSON.stringify({ version: '0.2.0', dependencies: { react: '20' } }));
        head = commit('Change web dependency');
        expect(await mobileSelection(head, 'android', true, directory)).toMatchObject({ publish: false });
        file('apps/mobile/android/build.gradle', 'native update');
        head = commit('Change Android shell');
        expect(await mobileSelection(head, 'android', true, directory)).toMatchObject({
            publish: true,
            version: '0.2.1',
        });
        expect(await mobileSelection(head, 'ios', true, directory)).toMatchObject({ publish: false });
        file(
            'apps/mobile/package.json',
            JSON.stringify({ version: '0.2.0', dependencies: { '@capacitor/core': '9.2.1' } })
        );
        head = commit('Change native plugin dependency');
        expect(await mobileSelection(head, 'ios', true, directory)).toMatchObject({ publish: true, version: '0.2.1' });
    });

    test('rebuilds when the source shell version is ahead and rejects older sources', async () => {
        vi.mocked(downloadAsset).mockResolvedValue(
            JSON.stringify({ versionCode: 1, revision: source, version: '0.1.0' })
        );
        expect(await mobileSelection(source, 'ios', true, directory)).toMatchObject({
            publish: true,
            version: '0.2.0',
        });
        vi.mocked(downloadAsset).mockResolvedValue(
            JSON.stringify({ versionCode: 1, revision: source, version: '0.3.0' })
        );
        await expect(mobileSelection(source, 'ios', true, directory)).rejects.toThrow(/predates ios shell/);
        expect(await mobileSelection(source, 'ios', false, directory)).toEqual({
            publish: false,
            explanation: 'Publication disabled',
        });
    });

    test('bumps a legacy shell receipt conservatively when its revision is missing', async () => {
        vi.mocked(downloadAsset).mockResolvedValue(JSON.stringify({ versionCode: 1, version: '0.2.0' }));
        expect(await mobileSelection(source, 'android', true, directory)).toMatchObject({
            publish: true,
            version: '0.2.1',
        });
    });

    test('plans Stable mobile web independently from native shells', async () => {
        vi.mocked(downloadAsset).mockResolvedValue(undefined);
        expect(await mobileWebSelection(source, directory)).toMatchObject({ publish: true });
        const manifest = {
            format: 1,
            target: 'mobile',
            channel: 'stable',
            version: 1,
            minShell: '0.2.0',
            archive: {
                name: 'mobile-bundle-1.zip',
                sha256: 'a'.repeat(64),
                size: 1,
            },
            files: { 'index.html': { sha256: 'b'.repeat(64), size: 1 } },
        };
        vi.mocked(downloadAsset).mockResolvedValue(JSON.stringify({ body: JSON.stringify(manifest) }));
        file('unrelated.txt', 'unrelated');
        let head = commit('Unrelated change');
        expect(await mobileWebSelection(head, directory)).toMatchObject({ publish: false });
        file('apps/mobile/src/App.tsx', 'web update');
        head = commit('Change mobile web');
        expect(await mobileWebSelection(head, directory)).toMatchObject({ publish: true });
        expect(vi.mocked(downloadAsset)).toHaveBeenCalledWith('mobile-ota', 'manifest.json');
    });

    test('approves a mobile-only patch version bump and builds OTA from that snapshot', () => {
        // Include the mobile workspace version in both the source and prepared locks.
        file(
            'bun.lock',
            `{
    "apps/desktop": {
      "name": "@clowdy/desktop",
      "version": "0.1.18",
    },
    "apps/mobile": {
      "name": "@clowdy/mobile",
      "version": "0.2.0",
    },
}
`
        );
        source = commit('Record mobile workspace');
        git('checkout', '-b', 'approve');
        request({ desktop: { kind: 'none' }, cloud: false, mobileWeb: true, android: true });
        file('apps/mobile/package.json', JSON.stringify({ version: '0.2.1', name: 'mobile' }));
        file('bun.lock', git('show', `${source}:bun.lock`).replace('"0.2.0"', '"0.2.1"'));
        const build = commit('Prepare mobile shell release');
        git('checkout', 'main');
        git('merge', '--no-ff', 'approve');
        const lines = approve(source).split('\n');
        expect(lines).toContain(`mobile_source=${build}`);
        expect(lines).toContain('mobile_web=true');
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

    test('rejects a mobile shell approval that changes dependencies', () => {
        git('checkout', '-b', 'approve');
        request({ desktop: { kind: 'none' }, cloud: false, android: true });
        file(
            'apps/mobile/package.json',
            JSON.stringify({ version: '0.2.0', name: 'mobile', dependencies: { react: '20' } })
        );
        commit('Alter shell dependencies after planning');
        git('checkout', 'main');
        git('merge', '--no-ff', 'approve');
        expect(() => approve(source)).toThrow(/only the package version/);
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
