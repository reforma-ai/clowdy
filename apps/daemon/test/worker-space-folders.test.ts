import { afterAll, afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DIFFERENT_REPOSITORY } from '@clowdy/protocol';

import { materializeSpaceProject, WorkerSpaceEnsurer, withSpaceProvisionLock } from '../src/backend/worker/spaceEnsure';
import { WorkerSpaceFolders } from '../src/backend/worker/spaceFolders';
import { WorkerStore } from '../src/backend/worker/store';
import { requireProject } from '../src/domain/projects';
import { cleanTempDirs, GateEngine, gateEngines, git, makeRepo, startHarness, tempDir, waitFor } from './helpers';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});
afterAll(cleanTempDirs);

const source = { url: 'https://example.test/team/repo.git' };
const input = { backendId: 'backend', spaceId: 'space', folders: [{ id: 'cloud', git: source }] };

async function fixture(engine?: GateEngine) {
    const h = await startHarness({}, engine ? { engines: gateEngines(engine) } : undefined);
    const data = tempDir('space-folder-worker');
    const worker = new WorkerStore(data);
    cleanup.push(
        () => h.stop(),
        () => worker.close()
    );
    const membership = {
        backendId: 'backend',
        machineId: 'machine',
        url: 'http://127.0.0.1:1',
        token: 'fixture',
        ca: null,
        createdAt: 1,
    };
    worker.saveMembership(membership);
    // Always inject a temporary home; these tests never scan the user's actual home.
    const home = realpathSync(tempDir('space-folder-home'));
    const folders = new WorkerSpaceFolders(h.daemon.services, worker, { home });
    const repo = makeRepo(home, 'repo');
    git(repo, 'remote', 'add', 'origin', 'git@example.test:team/repo.git');
    const attach = (path = repo) =>
        folders.attach({
            ...input,
            spaceName: 'Cloud',
            folders: [{ id: 'cloud', name: 'Repository', git: source, path }],
        });
    return { h, data, home, repo, worker, folders, membership, attach };
}

test('discovery proposes separate clones but collapses linked worktrees to their primary checkout', async () => {
    const f = await fixture();
    const clone = makeRepo(f.home, 'separate');
    git(clone, 'remote', 'add', 'origin', source.url);
    git(f.repo, 'worktree', 'add', '-b', 'linked', join(f.home, 'linked'));
    const fork = makeRepo(f.home, 'fork');
    git(fork, 'remote', 'add', 'origin', 'https://example.test/other/repo.git');
    const config = readFileSync(join(f.repo, '.git/config'), 'utf8');
    writeFileSync(join(f.repo, '.git/config'), `${config}\n[include]\n path = /does/not/exist\n`);
    expect(await f.folders.discover(input)).toEqual({
        folders: [{ folderId: 'cloud', candidates: [f.repo, clone].sort() }],
    });
    expect(f.worker.folderLinks('backend', 'space')).toEqual([]);
});

test('discovery restores exact non-Git bindings and leaves stale bindings unresolved', async () => {
    const f = await fixture();
    const plain = join(f.home, 'plain');
    mkdirSync(plain);
    f.worker.mapFolder('backend', 'space', 'plain', plain);
    f.worker.mapFolder('backend', 'space', 'cloud', join(f.home, 'gone'));
    expect(await f.folders.discover({ ...input, folders: [...input.folders, { id: 'plain', git: null }] })).toEqual({
        folders: [
            { folderId: 'cloud', candidates: [f.repo] },
            { folderId: 'plain', linkedPath: plain, candidates: [] },
        ],
    });
    expect(f.worker.folderLinks('backend', 'space')).toHaveLength(2);
});

test('unattended discovery includes ordinary Clowdy clones but skips managed roots and directory symlinks', async () => {
    const f = await fixture();
    const projects = join(f.home, 'projects');
    mkdirSync(projects);
    f.h.config.projectsDir = projects;
    const existing = makeRepo(projects, 'existing');
    git(existing, 'remote', 'add', 'origin', source.url);
    const managed = join(f.home, 'managed');
    mkdirSync(managed);
    f.h.config.workspacesDir = managed;
    const hidden = makeRepo(managed, 'clone');
    git(hidden, 'remote', 'add', 'origin', source.url);
    const external = makeRepo(tempDir('outside-home'), 'outside');
    git(external, 'remote', 'add', 'origin', source.url);
    symlinkSync(external, join(f.home, 'symlink'), 'dir');
    expect(await f.folders.discover(input)).toEqual({
        folders: [{ folderId: 'cloud', candidates: [existing, f.repo].sort() }],
    });
});

test('discovery reuses project and worker roots outside home and accepts cancellation', async () => {
    const f = await fixture();
    const external = realpathSync(makeRepo(tempDir('known-outside-home'), 'known'));
    git(external, 'remote', 'add', 'origin', source.url);
    f.h.ok('project.add', { folders: [external] });
    const mapped = realpathSync(makeRepo(tempDir('mapped-outside-home'), 'mapped'));
    git(mapped, 'remote', 'add', 'origin', source.url);
    f.worker.mapFolder('backend', 'another-space', 'another-folder', mapped);
    expect(await f.folders.discover(input)).toEqual({
        folders: [{ folderId: 'cloud', candidates: [external, mapped, f.repo].sort() }],
    });
    const controller = new AbortController();
    controller.abort();
    await expect(f.folders.discover(input, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
});

test('attachment preserves an explicitly selected linked worktree and survives worker reopen and normal ensure', async () => {
    const f = await fixture();
    const linked = join(f.home, 'chosen');
    git(f.repo, 'worktree', 'add', '-b', 'chosen', linked);
    const result = await f.attach(linked);
    expect(requireProject(f.h.daemon.services.store, result.projectId).folders.map(folder => folder.path)).toEqual([
        linked,
    ]);
    f.worker.close();
    const reopened = new WorkerStore(f.data);
    cleanup.push(() => reopened.close());
    const managed = tempDir('space-folder-no-clone');
    const ensured = await new WorkerSpaceEnsurer(f.h.daemon.services, reopened, managed).ensure(f.membership, {
        spaceId: 'space',
        spaceName: 'Cloud',
        folders: [{ id: 'cloud', name: 'Repository', git: source }],
    });
    expect({
        projectId: ensured.projectId,
        links: reopened.folderLinks('backend', 'space'),
        cloned: existsSync(join(managed, 'folders')),
    }).toEqual({
        projectId: result.projectId,
        links: [{ backendId: 'backend', spaceId: 'space', folderId: 'cloud', rootPath: linked }],
        cloned: false,
    });
});

test('attachment realpaths explicit outside-home non-Git paths and is idempotent under the Space lock', async () => {
    const f = await fixture();
    const plain = realpathSync(tempDir('plain-outside-home'));
    const alias = join(f.home, 'alias');
    symlinkSync(plain, alias, 'dir');
    const request = { ...input, spaceName: 'Cloud', folders: [{ id: 'plain', name: 'Plain', git: null, path: alias }] };
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
        release = resolve;
    });
    const held = withSpaceProvisionLock('backend', 'machine', 'space', () => gate);
    const pending = f.folders.attach(request);
    expect(f.worker.folderLinks('backend', 'space')).toEqual([]);
    release();
    await held;
    const [first, second] = await Promise.all([pending, f.folders.attach(request)]);
    expect({
        same: first.projectId === second.projectId,
        paths: requireProject(f.h.daemon.services.store, first.projectId).folders.map(folder => folder.path),
    }).toEqual({ same: true, paths: [plain] });
});

test('attachment replaces a stale mapping and project path without dropping unrelated bindings or folder IDs', async () => {
    const f = await fixture();
    const stale = makeRepo(f.home, 'stale');
    const keep = realpathSync(tempDir('unrelated-folder'));
    const project = f.h.ok('project.add', { folders: [stale, keep] }).project;
    f.worker.link(project.id, 'backend', 'space');
    f.worker.mapFolder('backend', 'space', 'cloud', stale);
    f.worker.mapFolder('backend', 'space', 'keep', keep);
    rmSync(stale, { recursive: true });
    const result = await f.attach();
    expect(result.projectId).toBe(project.id);
    expect(requireProject(f.h.daemon.services.store, project.id).folders).toEqual([
        { id: project.folders[0].id, path: f.repo },
        { id: project.folders[1].id, path: keep },
    ]);
    expect((await f.folders.discover(input)).folders).toEqual([
        { folderId: 'cloud', linkedPath: f.repo, candidates: [] },
    ]);
    expect(f.worker.folderLinks('backend', 'space')).toHaveLength(2);
});

test('explicit relink moves an unmapped project folder while preserving its ID and position', async () => {
    const f = await fixture();
    const previousPath = makeRepo(f.home, 'previous');
    const keep = makeRepo(f.home, 'keep');
    const project = f.h.ok('project.add', { folders: [keep, previousPath] }).project;
    f.worker.link(project.id, 'backend', 'space');

    const result = await f.folders.attach({
        ...input,
        spaceName: 'Cloud',
        folders: [{ id: 'cloud', name: 'Repository', git: source, path: f.repo, previousPath }],
    });
    expect({
        projectId: result.projectId,
        folders: requireProject(f.h.daemon.services.store, project.id).folders,
        discovered: await f.folders.discover(input),
    }).toEqual({
        projectId: project.id,
        folders: [project.folders[0], { id: project.folders[1].id, path: f.repo }],
        discovered: { folders: [{ folderId: 'cloud', linkedPath: f.repo, candidates: [] }] },
    });
});

test('attachment rejects two selected folder identities for the same canonical directory', async () => {
    const f = await fixture();
    const alias = join(f.home, 'alias');
    symlinkSync(f.repo, alias, 'dir');

    await expect(
        f.folders.attach({
            ...input,
            spaceName: 'Cloud',
            folders: [
                { id: 'cloud', name: 'Repository', git: source, path: f.repo },
                { id: 'other', name: 'Other', git: null, path: alias },
            ],
        })
    ).rejects.toMatchObject({ code: 'conflict' });
    expect({
        project: f.worker.projectOf('backend', 'space'),
        links: f.worker.folderLinks('backend', 'space'),
    }).toEqual({ project: undefined, links: [] });
});

test('attachment names the reason when a folder holds another repository or none', async () => {
    const f = await fixture();
    const other = { url: 'https://example.com/another/repository.git' };

    for (const folder of [
        { id: 'cloud', name: 'Repository', git: other, path: f.repo },
        { id: 'cloud', name: 'Repository', git: source, path: f.home },
    ])
        await expect(f.folders.attach({ ...input, spaceName: 'Cloud', folders: [folder] })).rejects.toMatchObject({
            code: 'conflict',
            details: { reason: DIFFERENT_REPOSITORY },
        });
});

test('attachment rejects a canonical directory already bound to another folder identity', async () => {
    const f = await fixture();
    const { projectId } = await f.attach();
    const alias = join(f.home, 'alias');
    symlinkSync(f.repo, alias, 'dir');

    await expect(
        f.folders.attach({
            ...input,
            spaceName: 'Cloud',
            folders: [{ id: 'other', name: 'Other', git: null, path: alias }],
        })
    ).rejects.toMatchObject({ code: 'conflict' });
    expect({
        mapped: f.worker.folderLinks('backend', 'space').map(({ folderId, rootPath }) => [folderId, rootPath]),
        paths: requireProject(f.h.daemon.services.store, projectId).folders.map(folder => folder.path),
    }).toEqual({ mapped: [['cloud', f.repo]], paths: [f.repo] });
});

test.each([
    { explicit: false, missing: false },
    { explicit: true, missing: false },
    { explicit: false, missing: true },
])('relink refuses a prior root shared via a saved alias %j', async ({ explicit, missing }) => {
    const f = await fixture();
    const previousPath = makeRepo(f.home, 'previous');
    const alias = join(f.home, 'alias');
    symlinkSync(previousPath, alias, 'dir');
    const project = f.h.ok('project.add', { folders: [previousPath] }).project;
    f.worker.link(project.id, 'backend', 'space');
    f.worker.mapFolder('backend', 'space', 'cloud', previousPath);
    f.worker.mapFolder('backend', 'space', 'other', alias);
    if (missing) rmSync(previousPath, { recursive: true });

    await expect(
        f.folders.attach({
            ...input,
            spaceName: 'Cloud',
            folders: [
                { id: 'cloud', name: 'Repository', git: source, path: f.repo, ...(explicit && { previousPath }) },
            ],
        })
    ).rejects.toMatchObject({ code: 'conflict' });
    expect({
        folders: requireProject(f.h.daemon.services.store, project.id).folders,
        mapped: f.worker.folderLinks('backend', 'space').map(({ folderId, rootPath }) => [folderId, rootPath]),
    }).toEqual({
        folders: project.folders,
        mapped: [
            ['cloud', previousPath],
            ['other', alias],
        ],
    });
});

test('explicit relink refuses a previous path from a different Space project', async () => {
    const f = await fixture();
    const keep = makeRepo(f.home, 'keep');
    const previousPath = makeRepo(f.home, 'other');
    const project = f.h.ok('project.add', { folders: [keep] }).project;
    const other = f.h.ok('project.add', { folders: [previousPath] }).project;
    f.worker.link(project.id, 'backend', 'space');
    f.worker.link(other.id, 'backend', 'other-space');

    await expect(
        f.folders.attach({
            ...input,
            spaceName: 'Cloud',
            folders: [{ id: 'cloud', name: 'Repository', git: source, path: f.repo, previousPath }],
        })
    ).rejects.toMatchObject({ code: 'conflict' });
    expect({
        requested: requireProject(f.h.daemon.services.store, project.id).folders,
        other: requireProject(f.h.daemon.services.store, other.id).folders,
        links: f.worker.folderLinks('backend', 'space'),
    }).toEqual({ requested: project.folders, other: other.folders, links: [] });
});

test('explicit relink refuses to move the main folder during an unfinished run', async () => {
    const gate = new GateEngine();
    const f = await fixture(gate);
    const previousPath = makeRepo(f.home, 'running');
    const project = f.h.ok('project.add', { folders: [previousPath] }).project;
    f.worker.link(project.id, 'backend', 'space');
    const chat = f.h.ok('chat.create', { projectId: project.id }).chat;
    f.h.ok('chat.send', { chatId: chat.id, text: 'Working in this folder' });
    await waitFor(() => gate.isStarted('Working in this folder'), 'a run in the main folder');

    await expect(
        f.folders.attach({
            ...input,
            spaceName: 'Cloud',
            folders: [{ id: 'cloud', name: 'Repository', git: source, path: f.repo, previousPath }],
        })
    ).rejects.toMatchObject({ code: 'conflict' });
    expect({
        folders: requireProject(f.h.daemon.services.store, project.id).folders,
        links: f.worker.folderLinks('backend', 'space'),
    }).toEqual({ folders: project.folders, links: [] });
});

test('a mismatched selection fails before any mapping and a later valid retry succeeds', async () => {
    const f = await fixture();
    const wrong = makeRepo(f.home, 'wrong');
    git(wrong, 'remote', 'add', 'origin', 'https://example.test/fork/repo.git');
    await expect(
        f.folders.attach({
            ...input,
            spaceName: 'Cloud',
            folders: [
                { id: 'cloud', name: 'Correct', git: source, path: f.repo },
                { id: 'wrong', name: 'Wrong', git: source, path: wrong },
            ],
        })
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(f.worker.folderLinks('backend', 'space')).toEqual([]);
    expect((await f.attach()).projectId).toBe(f.worker.projectOf('backend', 'space')!);
});

test('attachment refuses to steal an existing project linked to a different Space', async () => {
    const f = await fixture();
    const project = f.h.ok('project.add', { folders: [f.repo] }).project;
    f.worker.link(project.id, 'backend', 'other-space');
    await expect(f.attach()).rejects.toMatchObject({ code: 'conflict' });
    expect(f.worker.linkOf(project.id)?.spaceId).toBe('other-space');
    expect(f.worker.folderLinks('backend', 'space')).toEqual([]);
});

test('attachment recovers a stale project link and retains successful earlier folder selections on retry', async () => {
    const f = await fixture();
    f.worker.link('deleted-project', 'backend', 'space');
    const first = await f.attach();
    const plain = realpathSync(tempDir('additional-plain'));
    const second = await f.folders.attach({
        ...input,
        spaceName: 'Cloud',
        folders: [{ id: 'plain', name: 'Plain', git: null, path: plain }],
    });
    expect({
        projectId: second.projectId,
        roots: requireProject(f.h.daemon.services.store, first.projectId).folders.map(folder => folder.path),
        links: f.worker.projectLinks(),
    }).toEqual({
        projectId: first.projectId,
        roots: [f.repo, plain],
        links: [{ projectId: first.projectId, backendId: 'backend', spaceId: 'space' }],
    });
});

test.each(['relative/path', '/does/not/exist'])(
    'attachment rejects invalid path %s without creating a binding',
    async path => {
        const f = await fixture();
        await expect(f.attach(path)).rejects.toMatchObject({ code: 'invalid' });
        expect(f.worker.folderLinks('backend', 'space')).toEqual([]);
    }
);

test('attachment rechecks membership after waiting for concurrent provisioning', async () => {
    const f = await fixture();
    const held = withSpaceProvisionLock('backend', 'machine', 'space', async () => {
        f.worker.removeMembership('backend');
    });
    const pending = f.attach();
    await held;
    await expect(pending).rejects.toMatchObject({ code: 'invalid' });
    expect(f.worker.projectLinks()).toEqual([]);
});

test('concurrent materialization of the same roots keeps the first Space assignment and refuses the other', async () => {
    const f = await fixture();
    const first = materializeSpaceProject(f.h.daemon.services, f.worker, 'backend', 'first-space', 'First', [f.repo]);
    const second = materializeSpaceProject(f.h.daemon.services, f.worker, 'backend', 'second-space', 'Second', [
        f.repo,
    ]);
    const outcomes = await Promise.all([
        first.then(
            project => ({ projectId: project.id }),
            error => ({ code: error.code })
        ),
        second.then(
            project => ({ projectId: project.id }),
            error => ({ code: error.code })
        ),
    ]);
    const projectId = f.worker.projectOf('backend', 'first-space')!;
    expect(outcomes).toEqual([{ projectId }, { code: 'conflict' }]);
    expect(f.worker.projectLinks()).toEqual([{ projectId, backendId: 'backend', spaceId: 'first-space' }]);
});

test('materialization refuses the actual Personal project returned for a canonicalized folder alias', async () => {
    const f = await fixture();
    const alias = join(f.home, 'personal-alias');
    symlinkSync(f.h.personal.folders[0].path, alias, 'dir');
    await expect(
        materializeSpaceProject(f.h.daemon.services, f.worker, 'backend', 'space', 'Cloud', [alias])
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(f.worker.projectLinks()).toEqual([]);
});
