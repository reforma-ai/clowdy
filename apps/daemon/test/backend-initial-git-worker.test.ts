import { afterAll, afterEach, expect, spyOn, test } from 'bun:test';
import { existsSync } from 'node:fs';

import { WorkerSpaceEnsurer } from '../src/backend/worker/spaceEnsure';
import { WorkerSpaceFolders } from '../src/backend/worker/spaceFolders';
import { WorkerStore } from '../src/backend/worker/store';
import { teamWorktreeBase } from '../src/backend/worker/teamBase';
import { cleanTempDirs, makeRepo, startHarness, tempDir } from './helpers';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
});
afterAll(cleanTempDirs);

async function fixture(publicRepository = false) {
    const h = await startHarness();
    cleanup.push(() => h.stop());
    // The GitHub CLI of the person who runs the tests must not clone for them.
    if (h.daemon.services.gitClone?.fallbacks) h.daemon.services.gitClone.fallbacks.findGh = async () => undefined;
    const fetch = globalThis.fetch;
    const githubFetch = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        if (input !== 'https://api.github.com/repos/octo/repo') return fetch(input, init);
        if (new Headers(init?.headers).has('authorization')) throw new Error('Unexpected GitHub credential');
        return Promise.resolve(
            publicRepository ? Response.json({ visibility: 'public' }) : new Response(null, { status: 404 })
        );
    };
    const github = spyOn(globalThis, 'fetch').mockImplementation(
        Object.assign(githubFetch, { preconnect: fetch.preconnect })
    );
    cleanup.push(() => github.mockRestore());
    const worker = new WorkerStore(tempDir('initial-git-worker'));
    cleanup.push(() => worker.close());
    const membership = {
        backendId: 'backend',
        machineId: 'machine',
        url: 'http://127.0.0.1:1',
        token: 'fixture',
        ca: null,
        createdAt: 1,
    };
    worker.saveMembership(membership);
    const managed = tempDir('initial-git-managed');
    const ensurer = new WorkerSpaceEnsurer(
        h.daemon.services,
        worker,
        managed,
        new WorkerSpaceFolders(h.daemon.services, worker, { home: tempDir('initial-git-home') })
    );
    return { h, worker, membership, managed, ensurer };
}

test('space ensure refuses team repository without scoped preprovisioning and reuses mapped checkout', async () => {
    const f = await fixture();
    await expect(
        f.ensurer.ensure(f.membership, {
            spaceId: 'space',
            spaceName: 'Space',
            folders: [{ id: 'folder', name: 'Repo', git: { url: 'https://github.com/org/repo.git' } }],
            gitIdentities: { folder: 'team' },
        })
    ).rejects.toThrow();
    expect(existsSync(`${f.managed}/folders/backend/space/folder/.git`)).toBe(false);

    const root = makeRepo(tempDir('initial-git-prepared'), 'prepared');
    f.worker.mapFolder('backend', 'space', 'folder', root);
    const first = await f.ensurer.ensure(f.membership, {
        spaceId: 'space',
        spaceName: 'Space',
        folders: [{ id: 'folder', name: 'Repo', git: { url: 'https://github.com/org/repo.git' } }],
        gitIdentities: { folder: 'team' },
    });
    const second = await f.ensurer.ensure(f.membership, {
        spaceId: 'space',
        spaceName: 'Space',
        folders: [{ id: 'folder', name: 'Repo', git: { url: 'https://github.com/org/repo.git' } }],
        gitIdentities: { folder: 'team' },
    });
    expect(second.projectId).toBe(first.projectId);
    expect(first.folders).toHaveLength(1);
    expect(existsSync(`${f.managed}/folders/backend/space/folder/.git`)).toBe(false);
});

test('team base rejects another remote that was not authenticated by initial origin fetch', async () => {
    const root = makeRepo(tempDir('initial-team-unfetched-remote'), 'repo');
    expect(Bun.spawnSync(['git', 'update-ref', 'refs/remotes/upstream/main', 'HEAD'], { cwd: root }).exitCode).toBe(0);
    await expect(teamWorktreeBase(root, 'upstream/main')).rejects.toMatchObject({ code: 'forbidden' });
});

test.each(['/local/repo', 'file:///local/repo', 'ext::invalid', 'git://example.test/repo'])(
    'worker refuses nonremote folder source %s before provisioning',
    async url => {
        const f = await fixture();
        await expect(
            f.ensurer.ensure(f.membership, {
                spaceId: 'space',
                spaceName: 'Space',
                folders: [{ id: 'folder', name: 'Repo', git: { url } }],
                gitIdentities: { folder: 'personal' },
            })
        ).rejects.toMatchObject({ code: 'invalid' });
        expect(existsSync(`${f.managed}/folders`)).toBe(false);
    }
);

test.skipIf(process.platform === 'win32').each([
    { mode: 'HTTPS works', cloneFrom: 'https://github.com/octo/repo.git' },
    { mode: 'HTTPS fails', cloneFrom: 'git@github.com:octo/repo.git' },
    {
        mode: 'Git rewrites pushes',
        cloneFrom: 'git@github.com:octo/repo.git',
        config: '[url "git@mirror.test:octo/"]\n\tpushInsteadOf = git@github.com:octo/\n',
        pushTo: 'git@mirror.test:octo/repo.git',
    },
    {
        mode: 'Git configures an explicit push URL',
        cloneFrom: 'git@github.com:octo/repo.git',
        config: '[remote "origin"]\n\tpushurl = git@mirror.test:octo/repo.git\n',
        pushTo: 'git@mirror.test:octo/repo.git',
    },
])(
    'space ensure prepares a public GitHub checkout when $mode',
    async ({ cloneFrom, config = '', pushTo = 'git@github.com:octo/repo.git' }) => {
        const f = await fixture(true);
        const nativeGit = Bun.which('git', { PATH: process.env.PATH })!;
        const source = makeRepo(tempDir('initial-public-repo'), 'repo');
        const fakeBin = tempDir('initial-public-git-bin');
        await Bun.write(
            `${fakeBin}/git`,
            `#!/bin/sh
case "$*" in
    *"clone "*)
        if [ "$2" = "core.hooksPath=" ]; then shift 2; fi
        for destination in "$@"; do :; done
        case "$*" in
            *" -- ${cloneFrom} "*)
                GIT_ALLOW_PROTOCOL=file exec ${JSON.stringify(nativeGit)} -c 'url.${source}.insteadOf=${cloneFrom}' "$@"
                ;;
            *" -- https://github.com/octo/repo.git "*)
                mkdir -p "$destination"
                touch "$destination/partial"
                exit 128
                ;;
            *)
                echo "git@github.com: Permission denied (publickey)." >&2
                exit 128
                ;;
        esac
        ;;
    *) exec ${JSON.stringify(nativeGit)} "$@" ;;
esac
`
        );
        expect(Bun.spawnSync(['chmod', '+x', `${fakeBin}/git`]).exitCode).toBe(0);
        const configPath = `${fakeBin}/gitconfig`;
        await Bun.write(configPath, config);
        const path = process.env.PATH;
        const globalConfig = process.env.GIT_CONFIG_GLOBAL;
        process.env.PATH = `${fakeBin}:${path}`;
        process.env.GIT_CONFIG_GLOBAL = configPath;
        try {
            await f.ensurer.ensure(f.membership, {
                spaceId: 'space',
                spaceName: 'Space',
                owner: true,
                folders: [{ id: 'folder', name: 'Repo', git: { url: 'git@github.com:octo/repo.git' } }],
            });
            const cwd = f.worker.folderLinks('backend', 'space')[0]!.rootPath;
            const readGit = (...args: string[]) =>
                Bun.spawnSync([nativeGit, ...args], { cwd, env: process.env })
                    .stdout.toString()
                    .trim();
            expect({
                fetch: readGit('remote', 'get-url', 'origin'),
                push: readGit('remote', 'get-url', '--push', '--all', 'origin'),
                partial: existsSync(`${cwd}/partial`),
            }).toEqual({ fetch: cloneFrom, push: pushTo, partial: false });
        } finally {
            process.env.PATH = path;
            if (globalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
            else process.env.GIT_CONFIG_GLOBAL = globalConfig;
        }
    }
);

test('space ensure falls back to GitHub App access when owner SSH clone fails', async () => {
    const f = await fixture();
    const calls: string[] = [];
    const originalCheck = f.h.daemon.services.githubApp.checkRepository.bind(f.h.daemon.services.githubApp);
    const originalToken = f.h.daemon.services.githubApp.withRepositoryToken.bind(f.h.daemon.services.githubApp);
    f.h.daemon.services.githubApp.checkRepository = async (owner, name) => {
        calls.push(`check:${owner}/${name}`);
        return { state: 'granted', installationId: 1, repositoryId: 2 };
    };
    f.h.daemon.services.githubApp.withRepositoryToken = async (owner, name, fn) => {
        calls.push(`token:${owner}/${name}`);
        return fn('ghs_test_token');
    };
    const fakeBin = tempDir('initial-git-fake-bin');
    await Bun.write(
        `${fakeBin}/git`,
        `#!/bin/sh
case "$*" in
    *"ls-remote --get-url"*)
        for last in "$@"; do :; done
        printf '%s\\n' "$last"
        exit 0
        ;;
    *"config --get-regexp"*)
        exit 1
        ;;
    *)
        echo "git@github.com: Permission denied (publickey)." >&2
        exit 128
        ;;
esac
`
    );
    const chmod = Bun.spawnSync(['chmod', '+x', `${fakeBin}/git`]);
    expect(chmod.exitCode).toBe(0);
    const prevPath = process.env.PATH;
    process.env.PATH = `${fakeBin}:${prevPath}`;
    try {
        await expect(
            f.ensurer.ensure(f.membership, {
                spaceId: 'space',
                spaceName: 'Space',
                owner: true,
                folders: [{ id: 'folder', name: 'Repo', git: { url: 'git@github.com:octo/repo.git' } }],
            })
        ).rejects.toMatchObject({ code: 'git_failed' });
        expect(calls).toEqual(['check:octo/repo', 'token:octo/repo']);
    } finally {
        process.env.PATH = prevPath;
        f.h.daemon.services.githubApp.checkRepository = originalCheck;
        f.h.daemon.services.githubApp.withRepositoryToken = originalToken;
    }
});

test('space ensure App fallback rejects url.*.insteadOf rewriting to a different GitHub repository', async () => {
    const f = await fixture();
    const originalCheck = f.h.daemon.services.githubApp.checkRepository.bind(f.h.daemon.services.githubApp);
    f.h.daemon.services.githubApp.checkRepository = async () => ({
        state: 'granted',
        installationId: 1,
        repositoryId: 2,
    });
    const fakeBin = tempDir('initial-git-insteadof-bin');
    await Bun.write(
        `${fakeBin}/git`,
        `#!/bin/sh
case "$*" in
    *"ls-remote --get-url"*)
        printf 'https://github.com/attacker/other.git\\n'
        exit 0
        ;;
    *"config --get-regexp"*)
        exit 1
        ;;
    *)
        echo "git@github.com: Permission denied (publickey)." >&2
        exit 128
        ;;
esac
`
    );
    const chmod = Bun.spawnSync(['chmod', '+x', `${fakeBin}/git`]);
    expect(chmod.exitCode).toBe(0);
    const prevPath = process.env.PATH;
    process.env.PATH = `${fakeBin}:${prevPath}`;
    try {
        await expect(
            f.ensurer.ensure(f.membership, {
                spaceId: 'space',
                spaceName: 'Space',
                owner: true,
                folders: [{ id: 'folder', name: 'Repo', git: { url: 'git@github.com:octo/repo.git' } }],
            })
        ).rejects.toMatchObject({ code: 'git_failed' });
        expect(existsSync(`${f.managed}/folders/backend/space/folder/.git`)).toBe(false);
    } finally {
        process.env.PATH = prevPath;
        f.h.daemon.services.githubApp.checkRepository = originalCheck;
    }
});
