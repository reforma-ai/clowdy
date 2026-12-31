import { afterAll, afterEach, expect, test } from 'bun:test';
import {
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    utimesSync,
    writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { DIFFERENT_REPOSITORY } from '@clowdy/protocol';

import { folderSetupState } from '../src/backend/worker/folderSetup';
import { materializeSpaceProject, WorkerSpaceEnsurer, withSpaceProvisionLock } from '../src/backend/worker/spaceEnsure';
import { repositoryIdentity, WorkerSpaceFolders } from '../src/backend/worker/spaceFolders';
import { WorkerStore } from '../src/backend/worker/store';
import { requireProject } from '../src/domain/projects';
import { isBeingCloned, reserveClone } from '../src/domain/workspaces';
import { addressLike } from '../src/git/origin';
import { WorkspaceProvisioner } from '../src/workspace-provisioning';
import { cleanTempDirs, GateEngine, gateEngines, git, makeRepo, startHarness, tempDir, waitFor } from './helpers';

import type { SpaceEnsurePayload } from '../src/backend/worker/spaceEnsure';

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

/** The copies the search finds, whichever was used last. */
const copiesOf = async (folders: WorkerSpaceFolders) => (await folders.discover(input)).folders[0]!.candidates.sort();

test('discovery proposes separate clones but collapses linked worktrees to their primary checkout', async () => {
    const f = await fixture();
    const clone = makeRepo(f.home, 'separate');
    git(clone, 'remote', 'add', 'origin', source.url);
    git(f.repo, 'worktree', 'add', '-b', 'linked', join(f.home, 'linked'));
    const fork = makeRepo(f.home, 'fork');
    git(fork, 'remote', 'add', 'origin', 'https://example.test/other/repo.git');
    const config = readFileSync(join(f.repo, '.git/config'), 'utf8');
    writeFileSync(join(f.repo, '.git/config'), `${config}\n[include]\n path = /does/not/exist\n`);
    expect(await copiesOf(f.folders)).toEqual([f.repo, clone].sort());
    expect(f.worker.folderLinks('backend', 'space')).toEqual([]);
});

test('discovery finds a clone whose address has a login in it', async () => {
    const f = await fixture();
    git(f.repo, 'remote', 'set-url', 'origin', 'https://someone:secret@example.test/team/repo.git');
    expect(await copiesOf(f.folders)).toEqual([f.repo]);
});

test.each([
    ['git@ssh.bitbucket.org:acme/app.git', 'https://bitbucket.org/acme/app.git'],
    ['git@bitbucket.org:acme/app.git', 'https://bitbucket.org/acme/app'],
    ['git@ssh.dev.azure.com:v3/acme/My%20Site/app', 'https://dev.azure.com/acme/My%20Site/_git/app'],
])('%s is the repository of its web address', (ssh, web) => {
    expect(repositoryIdentity(ssh)).toBeDefined();
    expect(repositoryIdentity(ssh)).toBe(repositoryIdentity(web));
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
    expect(await copiesOf(f.folders)).toEqual([existing, f.repo].sort());
});

test('discovery skips media, system, bundle, and other agent or software folders, and stops inside git repositories', async () => {
    const f = await fixture();
    const addClone = (parent: string, name: string) => {
        mkdirSync(parent, { recursive: true });
        const clone = makeRepo(parent, name);
        git(clone, 'remote', 'add', 'origin', source.url);
        return clone;
    };

    // Skipped at home root: OS media/system, other agents, cloud drives, VMs, and runtime caches.
    for (const dir of [
        'Music',
        'Pictures',
        'Movies',
        'Public',
        'Orca',
        'orca-workspaces',
        'conductor/workspaces/repo',
        'superset',
        'Dropbox',
        'OrbStack',
        'go/src',
    ]) {
        addClone(join(f.home, dir), 'ignored');
    }

    // Skipped anywhere: macOS package bundles (even inside Documents) and repos nested inside another git repo.
    addClone(join(f.home, 'Documents', 'Photos Library.photoslibrary'), 'ignored');
    addClone(join(f.home, 'Documents', 'MyApp.app', 'Contents'), 'ignored');
    const outer = makeRepo(f.home, 'outer');
    addClone(outer, 'nested');

    // Kept: Desktop, Documents, and folders with skipped names nested below a dev root.
    const inDocuments = addClone(join(f.home, 'Documents', 'GitHub'), 'doc-repo');
    const inDesktop = addClone(join(f.home, 'Desktop'), 'desk-repo');
    const inWorkMusic = addClone(join(f.home, 'WORK', 'music'), 'music-repo');
    const inWorkOrca = addClone(join(f.home, 'WORK', 'orca'), 'orca-repo');

    // A dotfile repository at the home root itself must not stop traversal into subdirectories.
    git(f.home, 'init', '-q');

    expect(await copiesOf(f.folders)).toEqual([f.repo, inDocuments, inDesktop, inWorkMusic, inWorkOrca].sort());
});

test('discovery reuses project and worker roots outside home and accepts cancellation', async () => {
    const f = await fixture();
    const external = realpathSync(makeRepo(tempDir('known-outside-home'), 'known'));
    git(external, 'remote', 'add', 'origin', source.url);
    f.h.ok('project.add', { folders: [external] });
    const mapped = realpathSync(makeRepo(tempDir('mapped-outside-home'), 'mapped'));
    git(mapped, 'remote', 'add', 'origin', source.url);
    f.worker.mapFolder('backend', 'another-space', 'another-folder', mapped);
    expect(await copiesOf(f.folders)).toEqual([external, mapped, f.repo].sort());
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
    const ensured = await new WorkerSpaceEnsurer(
        f.h.daemon.services,
        reopened,
        managed,
        new WorkerSpaceFolders(f.h.daemon.services, reopened, { home: f.home })
    ).ensure(f.membership, {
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
        links: [
            {
                backendId: 'backend',
                spaceId: 'space',
                folderId: 'cloud',
                rootPath: linked,
                origin: null,
                gitUrl: source.url,
            },
        ],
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

/** A Space of a found repository, one that is not on the machine and a folder without a repository, with a projects folder of its own. */
async function placeFixture() {
    const f = await fixture();
    const projects = join(f.home, 'projects');
    f.h.config.projectsDir = projects;
    const other = { id: 'other', name: 'Other', git: { url: 'https://example.test/team/other.git' } };
    const cloud = { id: 'cloud', name: 'Repository', git: source };
    const notes = { id: 'notes', name: 'Notes', git: null };
    const place = (folders: { id: string; name: string; git: { url: string } | null }[] = [cloud, other, notes]) =>
        f.folders.place({ backendId: 'backend', spaceId: 'space', spaceName: 'Cloud', folders });
    const paths = () => {
        const id = f.worker.projectOf('backend', 'space');
        return id ? requireProject(f.h.daemon.services.store, id).folders.map(folder => folder.path) : [];
    };
    /** The daemon starts again: what it only kept in memory is gone. */
    const restart = () => {
        const worker = new WorkerStore(f.data);
        cleanup.push(() => worker.close());
        f.folders = new WorkerSpaceFolders(f.h.daemon.services, worker, { home: f.home });
    };
    return { ...f, projects, spaceDirectory: join(projects, 'cloud'), cloud, other, notes, place, paths, restart };
}

test('placing links the checkout that is on the disk and makes an empty folder for each of the others', async () => {
    const f = await placeFixture();
    const result = await f.place();

    expect(result).toEqual({
        projectId: f.worker.projectOf('backend', 'space')!,
        folders: [
            { folderId: 'cloud', path: f.repo, origin: 'found' },
            { folderId: 'other', path: join(f.spaceDirectory, 'other'), origin: 'placed' },
            { folderId: 'notes', path: join(f.spaceDirectory, 'Notes'), origin: 'placed' },
        ],
    });
    expect(f.paths()).toEqual([f.repo, join(f.spaceDirectory, 'other'), join(f.spaceDirectory, 'Notes')]);
    expect(readdirSync(join(f.spaceDirectory, 'other'))).toEqual([]);
    expect(await f.place()).toEqual(result);
});

test('reset pins the default instead of rediscovering the old checkout after restart', async () => {
    const f = await placeFixture();
    const projectId = (await f.place([f.cloud])).projectId!;
    const project = () => requireProject(f.h.daemon.services.store, projectId);
    const folder = project().folders[0]!;
    const request = { ...input, spaceName: 'Cloud', folders: [{ ...f.cloud, previousPath: folder.path }] } as const;
    const reset = (previousPath: string) =>
        f.folders.reset({ ...request, folders: [{ ...request.folders[0], previousPath }] });

    const path = join(f.spaceDirectory, 'repo');
    expect(await reset(f.repo)).toEqual({ projectId, path });
    await expect(reset(f.repo)).rejects.toMatchObject({ code: 'conflict' });
    expect(await reset(path)).toEqual({ projectId, path });
    f.restart();
    expect(await f.place([f.cloud])).toEqual({ projectId, folders: [{ folderId: 'cloud', path }] });
    expect(project().folders[0]).toMatchObject({ id: folder.id, path });
    expect(readdirSync(path)).toEqual([]);
    expect(folderSetupState(f.worker.folderLinks('backend', 'space')[0], path, false)).toEqual({
        cloneUrl: source.url,
    });
    expect(git(f.repo, 'remote', 'get-url', 'origin').trim()).toBe('git@example.test:team/repo.git');
});

test.each([false, true])(
    'reset reuses a compatible default checkout and skips unrelated files (%s)',
    async compatible => {
        const f = await placeFixture();
        const projectId = (await f.place([f.cloud, f.notes])).projectId!;
        const preferred = join(f.spaceDirectory, 'repo');
        if (compatible) {
            const repo = makeRepo(f.spaceDirectory, 'repo');
            git(repo, 'remote', 'add', 'origin', source.url);
        } else {
            mkdirSync(preferred);
            writeFileSync(join(preferred, 'keep.txt'), 'keep');
        }
        const reset = await f.folders.reset({
            ...input,
            spaceName: 'Cloud',
            folders: [{ ...f.cloud, previousPath: f.repo }],
        });

        expect(reset).toEqual({ projectId, path: compatible ? preferred : join(f.spaceDirectory, 'repo-2') });
        expect(existsSync(join(preferred, compatible ? '.git' : 'keep.txt'))).toBe(true);
        expect(existsSync(join(f.repo, '.git'))).toBe(true);
        expect(f.paths()).toContain(join(f.spaceDirectory, 'Notes'));
    }
);

test('reset refuses while a clone is targeting the parent of the default location', async () => {
    const f = await placeFixture();
    await f.place([f.cloud]);
    Object.defineProperty(f.h.daemon.services.gitClone, 'activePaths', { value: [f.spaceDirectory] });

    await expect(
        f.folders.reset({
            ...input,
            spaceName: 'Cloud',
            folders: [{ ...f.cloud, previousPath: f.repo }],
        })
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(f.paths()).toEqual([f.repo]);
});

test('two Spaces can both place infra even when their names collide', async () => {
    const f = await placeFixture();
    const infra = { id: 'infra', name: 'infra', git: null };
    const first = await f.place([infra]);
    const second = await f.folders.place({
        backendId: 'backend',
        spaceId: 'other-space',
        spaceName: 'Cloud',
        folders: [infra],
    });

    expect([first.folders[0]?.path, second.folders[0]?.path]).toEqual([
        join(f.projects, 'cloud', 'infra'),
        join(f.projects, 'cloud-2', 'infra'),
    ]);
});

test('placing takes the last used of several checkouts, and never uses a folder with files', async () => {
    const f = await placeFixture();
    const clone = makeRepo(f.home, 'separate');
    git(clone, 'remote', 'add', 'origin', source.url);
    const usedAt = (repo: string, at: string) =>
        utimesSync(join(repo, '.git', 'logs', 'HEAD'), new Date(at), new Date(at));
    usedAt(f.repo, '2026-01-01');
    usedAt(clone, '2026-02-01');

    expect((await f.place([f.cloud])).folders).toEqual([{ folderId: 'cloud', path: clone, origin: 'found' }]);

    await f.place([f.cloud, f.notes]);
    mkdirSync(join(f.spaceDirectory, 'other'));
    writeFileSync(join(f.spaceDirectory, 'other', 'mine.txt'), 'mine');
    expect((await f.place([f.cloud, f.notes, f.other])).folders).toEqual([
        { folderId: 'cloud', path: clone, origin: 'found' },
        { folderId: 'notes', path: join(f.spaceDirectory, 'Notes'), origin: 'placed' },
        { folderId: 'other', path: join(f.spaceDirectory, 'other-2'), origin: 'placed' },
    ]);
});

test('a Space that comes back takes a checkout over the empty folder it had', async () => {
    const f = await placeFixture();
    const { projectId } = await f.place([f.other]);
    f.h.ok('project.delete', { projectId: projectId! });
    const late = makeRepo(f.home, 'late');
    git(late, 'remote', 'add', 'origin', f.other.git.url);

    expect((await f.place([f.other])).folders).toEqual([{ folderId: 'other', path: late, origin: 'found' }]);
    expect(f.paths()).toEqual([late]);
    expect(existsSync(join(f.spaceDirectory, 'other'))).toBe(false);
});

test('a checkout another Space works in is offered and never taken by itself', async () => {
    const f = await placeFixture();
    const mine = f.h.ok('project.add', { name: 'Mine', folders: [f.repo, makeRepo(f.home, 'more')] }).project;

    expect((await f.place([f.cloud])).folders).toEqual([
        { folderId: 'cloud', path: join(f.spaceDirectory, 'repo'), origin: 'placed', candidates: [f.repo] },
    ]);
    // The Space would have the very folders the other one has, which is refused.
    f.h.ok('project.update', { projectId: mine.id, folders: [{ id: mine.folders[0].id }] });
    expect((await f.place([f.cloud])).folders).toEqual([
        { folderId: 'cloud', path: join(f.spaceDirectory, 'repo'), origin: 'placed' },
    ]);
    // The other copy is nobody's, so there is nothing to ask.
    const free = makeRepo(f.home, 'separate');
    git(free, 'remote', 'add', 'origin', source.url);
    f.restart();
    expect((await f.place([f.cloud])).folders).toEqual([{ folderId: 'cloud', path: free, origin: 'found' }]);
});

test('an empty folder gives way to a checkout that turns up, and goes away; one with files stays', async () => {
    const f = await placeFixture();
    await f.place([f.other, f.notes]);
    writeFileSync(join(f.spaceDirectory, 'Notes', 'a.md'), 'a');
    const late = makeRepo(f.home, 'late');
    git(late, 'remote', 'add', 'origin', f.other.git.url);

    f.restart();
    expect((await f.place([f.other, f.notes])).folders).toEqual([
        { folderId: 'other', path: late, origin: 'found' },
        { folderId: 'notes', path: join(f.spaceDirectory, 'Notes'), origin: 'placed' },
    ]);
    expect(f.paths()).toEqual([late, join(f.spaceDirectory, 'Notes')]);
    expect(existsSync(join(f.spaceDirectory, 'other'))).toBe(false);
});

test('the disk is walked once for a folder that is not there; later only the known folders are read', async () => {
    const f = await placeFixture();
    const empty = { folderId: 'other', path: join(f.spaceDirectory, 'other'), origin: 'placed' as const };
    await f.place([f.other]);
    const late = makeRepo(f.home, 'late');
    git(late, 'remote', 'add', 'origin', f.other.git.url);
    expect((await f.place([f.other])).folders).toEqual([empty]);

    // Another folder that is new to this machine is worth a walk, which serves this one too.
    const known = await f.place([f.other, f.cloud]);
    expect(known.folders).toEqual([
        { folderId: 'other', path: late, origin: 'found' },
        { folderId: 'cloud', path: f.repo, origin: 'found' },
    ]);
});

test('a checkout the walk found is taken without another walk once the Space that has it is gone', async () => {
    const f = await placeFixture();
    const mine = f.h.ok('project.add', { name: 'Mine', folders: [f.repo, makeRepo(f.home, 'more')] }).project;
    expect((await f.place([f.cloud])).folders[0]).toMatchObject({ origin: 'placed', candidates: [f.repo] });

    f.h.ok('project.delete', { projectId: mine.id });
    expect((await f.place([f.cloud])).folders).toEqual([{ folderId: 'cloud', path: f.repo, origin: 'found' }]);
});

test('a checkout that another Space brings to this machine is offered without a walk', async () => {
    const f = await placeFixture();
    await f.place([f.other]);
    const late = makeRepo(f.home, 'late');
    git(late, 'remote', 'add', 'origin', f.other.git.url);
    f.h.ok('project.add', { name: 'Mine', folders: [late, makeRepo(f.home, 'more')] });

    expect((await f.place([f.other])).folders).toEqual([
        { folderId: 'other', path: join(f.spaceDirectory, 'other'), origin: 'placed', candidates: [late] },
    ]);
});

test('a folder the user took out of the Space stays out, also when another one is placed', async () => {
    const f = await placeFixture();
    const { projectId } = await f.place([f.cloud, f.other]);
    const [first] = requireProject(f.h.daemon.services.store, projectId!).folders;
    f.h.ok('project.update', { projectId: projectId!, folders: [{ id: first!.id }] });

    expect((await f.place()).folders).toEqual([
        { folderId: 'cloud', path: f.repo, origin: 'found' },
        { folderId: 'other' },
        { folderId: 'notes', path: join(f.spaceDirectory, 'Notes'), origin: 'placed' },
    ]);
    expect(f.paths()).toEqual([f.repo, join(f.spaceDirectory, 'Notes')]);
});

test('placing knows the folders of a Space made on this machine and adds none beside them for an old name', async () => {
    const f = await placeFixture();
    const plain = join(f.home, 'Notes');
    mkdirSync(plain);
    const { project } = f.h.ok('project.add', { name: 'Mine', folders: [f.repo, plain] }) as {
        project: { id: string };
    };
    f.worker.link(project.id, 'backend', 'space');

    const old = { id: 'old', name: 'Old notes', git: null };
    // The second time the renamed checkout has a link, and is still a folder this machine gave the Space.
    for (const _ of [1, 2])
        expect((await f.place([f.cloud, f.notes, old])).folders).toEqual([
            { folderId: 'cloud', path: f.repo },
            { folderId: 'notes', path: plain },
            { folderId: 'old' },
        ]);
    expect(f.paths()).toEqual([f.repo, plain]);
    expect(f.worker.folderLinks('backend', 'space')).toMatchObject([{ folderId: 'cloud', origin: 'own' }]);
});

test('a checkout of a Space made on this machine that is gone is to be cloned again, also under another name', async () => {
    for (const isRenamed of [false, true]) {
        const f = await placeFixture();
        const { project } = f.h.ok('project.add', { name: 'Mine', folders: [f.repo] }) as { project: { id: string } };
        f.worker.link(project.id, 'backend', 'space');
        const cloud = { ...f.cloud, name: isRenamed ? 'Renamed' : basename(f.repo) };
        await f.place([cloud]);
        rmSync(f.repo, { recursive: true });

        expect((await f.place([cloud])).folders).toEqual([{ folderId: 'cloud', path: f.repo }]);
        expect(f.paths()).toEqual([f.repo]);
        const [link] = f.worker.folderLinks('backend', 'space');
        expect(folderSetupState(link, f.repo, false)).toEqual({ cloneUrl: source.url });
    }
});

test('a checkout that was gone before it was linked gets no other folder beside it', async () => {
    const f = await placeFixture();
    const { project } = f.h.ok('project.add', { name: 'Mine', folders: [f.repo] }) as { project: { id: string } };
    f.worker.link(project.id, 'backend', 'space');
    rmSync(f.repo, { recursive: true });

    expect((await f.place([f.cloud])).folders).toEqual([{ folderId: 'cloud' }]);
    expect(f.paths()).toEqual([f.repo]);
});

test('placing a Space whose folders are already in its local project never walks home', async () => {
    const f = await placeFixture();
    const { project } = f.h.ok('project.add', { name: 'Mine', folders: [f.repo] }) as { project: { id: string } };
    f.worker.link(project.id, 'backend', 'space');
    const sameNameCloud = { ...f.cloud, name: basename(f.repo) };

    // First place establishes the empty placed folder for `other` and walks once for it; `sameNameCloud` stays unlinked.
    const empty = { folderId: 'other', path: join(f.spaceDirectory, 'other'), origin: 'placed' as const };
    expect((await f.place([sameNameCloud, f.other])).folders).toEqual([{ folderId: 'cloud', path: f.repo }, empty]);
    expect(f.worker.folderLinks('backend', 'space').some(link => link.folderId === 'cloud')).toBe(false);

    // If `sameNameCloud` triggered another walk, `late` would be discovered and replace `other`.
    const late = makeRepo(f.home, 'late');
    git(late, 'remote', 'add', 'origin', f.other.git.url);
    expect((await f.place([sameNameCloud, f.other])).folders).toEqual([{ folderId: 'cloud', path: f.repo }, empty]);
});

test('a gone unlinked checkout walks home at most once', async () => {
    const f = await placeFixture();
    const { project } = f.h.ok('project.add', { name: 'Mine', folders: [f.repo] }) as { project: { id: string } };
    f.worker.link(project.id, 'backend', 'space');
    const empty = { folderId: 'other', path: join(f.spaceDirectory, 'other'), origin: 'placed' as const };
    await f.place([f.other]);
    rmSync(f.repo, { recursive: true });

    // First call with the gone unlinked folder walks once; subsequent calls reuse the cached walk.
    expect((await f.place([f.cloud, f.other])).folders).toEqual([{ folderId: 'cloud' }, empty]);
    const late = makeRepo(f.home, 'late');
    git(late, 'remote', 'add', 'origin', f.other.git.url);
    expect((await f.place([f.cloud, f.other])).folders).toEqual([{ folderId: 'cloud' }, empty]);
});

test('concurrent placements for the same Space walk home only once', async () => {
    const f = await placeFixture();
    let walks = 0;
    const target = f.folders as unknown as {
        search: (
            folders: unknown,
            signal: AbortSignal | undefined,
            options?: { walksHome?: boolean; paths?: readonly string[] }
        ) => Promise<Map<string, string[]>>;
    };
    const original = target.search.bind(f.folders);
    target.search = (folders, signal, options) => {
        if (options?.walksHome) walks++;
        return original(folders, signal, options);
    };

    const [first, second] = await Promise.all([f.place([f.other]), f.place([f.other])]);
    expect(walks).toBe(1);
    expect(first).toEqual(second);
    expect(first.folders).toEqual([{ folderId: 'other', path: join(f.spaceDirectory, 'other'), origin: 'placed' }]);
});

test('a folder without files moves to any place: a missing one, an empty one, or beside other files', async () => {
    const f = await placeFixture();
    await f.place([f.other]);
    const attach = (path: string, create = true) =>
        f.folders.attach({
            backendId: 'backend',
            spaceId: 'space',
            spaceName: 'Cloud',
            folders: [{ ...f.other, path, ...(create && { create: true as const }) }],
        });
    const full = join(f.home, 'work');
    mkdirSync(full);
    writeFileSync(join(full, 'x.txt'), 'x');

    await attach(join(f.home, 'new', 'place'));
    expect(f.paths()).toEqual([join(f.home, 'new', 'place')]);
    expect(existsSync(join(f.spaceDirectory, 'other'))).toBe(false);
    await attach(full);
    expect(f.paths()).toEqual([join(full, 'other')]);
    expect(f.worker.folderLinks('backend', 'space')[0]).toMatchObject({ origin: null, gitUrl: f.other.git.url });
    await expect(attach(f.repo)).rejects.toMatchObject({ details: { reason: DIFFERENT_REPOSITORY } });
    await expect(attach(full, false)).rejects.toMatchObject({ details: { reason: DIFFERENT_REPOSITORY } });
});

const NEW_URL = 'https://git.example.test/team/repo.git';
const movedPlace = {
    backendId: 'backend',
    spaceId: 'space',
    spaceName: 'Cloud',
    folders: [{ id: 'cloud', name: 'repo', git: { url: NEW_URL, previous: [source.url] } }],
};
const originOf = (path: string, ...args: string[]) => git(path, 'remote', 'get-url', ...args, 'origin').trim();

test('a clone follows the repository of its folder to a new address, once', async () => {
    const f = await fixture();
    await f.attach();
    git(f.repo, 'worktree', 'add', '-b', 'side', join(f.home, 'side'));
    writeFileSync(join(f.repo, 'draft.txt'), 'mine');
    const head = git(f.repo, 'rev-parse', 'HEAD');
    const [place] = (await f.folders.place(movedPlace)).folders;
    expect(place).toMatchObject({ folderId: 'cloud', path: f.repo, switched: true });
    expect(originOf(f.repo)).toBe(NEW_URL);
    expect(originOf(join(f.home, 'side'))).toBe(NEW_URL);
    expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(head);
    expect(readFileSync(join(f.repo, 'draft.txt'), 'utf8')).toBe('mine');
    expect(f.worker.folderLinks('backend', 'space')).toMatchObject([{ rootPath: f.repo, gitUrl: NEW_URL }]);
    expect((await f.folders.place(movedPlace)).folders[0]).not.toHaveProperty('switched');
});

test('an address the user chose for the clone stays, and so does a push address', async () => {
    const f = await fixture();
    await f.attach();
    const fork = 'git@example.test:me/repo.git';
    git(f.repo, 'remote', 'set-url', 'origin', fork);
    expect((await f.folders.place(movedPlace)).folders[0]).not.toHaveProperty('switched');
    expect(originOf(f.repo)).toBe(fork);
    git(f.repo, 'remote', 'set-url', 'origin', source.url);
    git(f.repo, 'remote', 'set-url', '--push', 'origin', fork);
    expect((await f.folders.place(movedPlace)).folders[0]).toMatchObject({ switched: true });
    expect([originOf(f.repo), originOf(f.repo, '--push')]).toEqual([NEW_URL, fork]);
});

test('a clone of a Space made on this machine follows without a link, and gets no other folder beside it', async () => {
    const f = await fixture();
    await f.attach();
    const projectId = f.worker.projectOf('backend', 'space')!;
    f.worker.db.run('DELETE FROM folder_links');
    const result = await f.folders.place(movedPlace);
    expect(result.folders).toMatchObject([{ folderId: 'cloud', path: f.repo, switched: true }]);
    expect(requireProject(f.h.daemon.services.store, projectId).folders).toHaveLength(1);
    expect(f.worker.folderLinks('backend', 'space')).toMatchObject([{ rootPath: f.repo, origin: 'own' }]);
});

test.each([
    ['git@github.com:old/app.git', 'https://github.com/new/app', 'git@github.com:new/app.git'],
    ['https://github.com/old/app.git', 'git@gitlab.com:new/app.git', 'https://gitlab.com/new/app.git'],
    ['git@github.com:old/app.git', 'https://git.corp.test/new/app', 'https://git.corp.test/new/app'],
    ['https://me:key@git.corp.test/old/app', 'https://git.corp.test/new/app', 'https://me:key@git.corp.test/new/app'],
    ['https://me@github.com/old/app.git', 'git@github.com:new/app.git', 'https://me@github.com/new/app.git'],
    ['https://me:key@git.corp.test/old/app', 'https://else.test/new/app', 'https://else.test/new/app'],
])('%s becomes the kind of address it was for %s', (current, next, expected) => {
    expect(addressLike(current, next)).toBe(expected);
});

test('a clone without a link that may be of another folder of the Space is left alone', async () => {
    const f = await fixture();
    await f.attach();
    f.worker.db.run('DELETE FROM folder_links');
    const [moved] = movedPlace.folders;
    const other = { id: 'other', name: 'other', git: source };
    const result = await f.folders.place({ ...movedPlace, folders: [{ ...moved!, name: 'elsewhere' }, other] });
    expect(result.folders.some(place => place.switched)).toBe(false);
    expect(originOf(f.repo)).toBe('git@example.test:team/repo.git');
    expect(result.folders[1]).toMatchObject({ folderId: 'other', path: f.repo });
});

test('a run that names some of the folders switches a clone without a link by its name only', async () => {
    const f = await fixture();
    await f.attach();
    f.worker.db.run('DELETE FROM folder_links');
    const [moved] = movedPlace.folders;
    await f.folders.placeForRun({ ...movedPlace, folders: [{ ...moved!, name: 'elsewhere' }] });
    expect(originOf(f.repo)).toBe('git@example.test:team/repo.git');
});

test('an old clone that is added goes to the folder that moved, and follows it', async () => {
    const f = await fixture();
    const [moved] = movedPlace.folders;
    await f.folders.attach({ ...movedPlace, folders: [{ ...moved!, path: f.repo }] });
    expect((await f.folders.place(movedPlace)).folders).toMatchObject([
        { folderId: 'cloud', path: f.repo, switched: true },
    ]);
    expect(originOf(f.repo)).toBe(NEW_URL);
});

test('a clone whose address cannot be changed is said to be behind, and follows the next time', async () => {
    const f = await fixture();
    await f.attach();
    f.worker.db.run('DELETE FROM folder_links');
    // What git itself leaves while another process writes the configuration.
    const lock = join(f.repo, '.git', 'config.lock');
    writeFileSync(lock, '');
    const [behind] = (await f.folders.place(movedPlace)).folders;
    expect(behind).toMatchObject({ folderId: 'cloud', path: f.repo, switchFailed: true });
    expect(behind).not.toHaveProperty('switched');
    rmSync(lock);
    const [place] = (await f.folders.place(movedPlace)).folders;
    expect(place).toMatchObject({ folderId: 'cloud', path: f.repo, switched: true });
    expect(place).not.toHaveProperty('switchFailed');
});

test('the state of a folder says what it still needs', async () => {
    const f = await placeFixture();
    await f.place();
    const state = (id: string, isRepository = false) => {
        const link = f.worker.folderLinks('backend', 'space').find(item => item.folderId === id)!;
        return folderSetupState(link, link.rootPath, isRepository);
    };

    expect(state('cloud', true)).toBeUndefined();
    expect(state('other')).toEqual({ cloneUrl: f.other.git.url });
    // A repository above an empty folder is not the folder's own.
    expect(state('other', true)).toEqual({ cloneUrl: f.other.git.url });
    expect(state('notes')).toEqual({});
    writeFileSync(join(f.spaceDirectory, 'other', '.DS_Store'), '');
    expect(state('other')).toEqual({ cloneUrl: f.other.git.url });
    writeFileSync(join(f.spaceDirectory, 'other', 'x'), '');
    writeFileSync(join(f.spaceDirectory, 'Notes', 'x'), '');
    expect(state('other')).toEqual({ cloneUrl: f.other.git.url, hasFiles: true });
    expect(state('notes')).toBeUndefined();
    // Git makes the repository first and fills it after: until it is done the folder is not ready.
    const link = f.worker.folderLinks('backend', 'space').find(item => item.folderId === 'cloud')!;
    expect(folderSetupState(link, link.rootPath, true, true)).toEqual({ cloneUrl: f.cloud.git.url, cloning: true });
});

test('one clone at a time goes into a folder, whoever asks for it', async () => {
    const f = await placeFixture();
    await f.place([f.other]);
    const { store } = f.h.daemon.services;
    const path = join(f.spaceDirectory, 'other');
    const release = reserveClone(store, path);
    const prepare = () =>
        new WorkspaceProvisioner(
            tempDir('space-folder-managed'),
            f.worker.folderLinks('backend', 'space'),
            async (_cwd, _url, destination) => void git(destination, 'init', '-q'),
            root => reserveClone(store, root)
        ).prepare({
            backendId: 'backend',
            spaceId: 'space',
            folders: [{ id: 'other', git: f.other.git }],
            workspace: { mode: 'root' },
        });

    await expect(prepare()).rejects.toMatchObject({ code: 'conflict' });
    expect(readdirSync(path)).toEqual([]);
    expect(isBeingCloned(store, path)).toBe(true);
    release();
    await prepare();
    expect({ files: readdirSync(path), isCloning: isBeingCloned(store, path) }).toEqual({
        files: ['.git'],
        isCloning: false,
    });
});

test('a remote run clones into the empty folder of the Space', async () => {
    const f = await placeFixture();
    await f.place([f.other]);
    const bare = join(f.home, 'other.git');
    git(f.home, 'clone', '-q', '--bare', f.repo, bare);
    const path = join(f.spaceDirectory, 'other');
    const [prepared] = await new WorkspaceProvisioner(
        tempDir('space-folder-managed'),
        f.worker.folderLinks('backend', 'space'),
        async (cwd, _url, destination) => void git(cwd, 'clone', '-q', bare, destination)
    ).prepare({
        backendId: 'backend',
        spaceId: 'space',
        folders: [{ id: 'other', git: f.other.git }],
        workspace: { mode: 'root' },
    });

    expect(prepared).toMatchObject({ rootPath: path, source: 'linked' });
    expect(existsSync(join(path, '.git'))).toBe(true);
});

/** A run started from another device, as the backend sends it here. */
async function runFixture() {
    const f = await placeFixture();
    const managed = tempDir('space-folder-run');
    const ensurer = new WorkerSpaceEnsurer(f.h.daemon.services, f.worker, managed, f.folders);
    const run = (
        folders: { id: string; name: string; git: { url: string; previous?: string[] } | null }[],
        owner = true
    ) => ensurer.ensure(f.membership, { spaceId: 'space', spaceName: 'Cloud', folders, owner });
    /** Every clone comes from the local repository: the addresses of the Space are not real ones. */
    const fakeRemote = () => {
        const bin = tempDir('space-folder-git');
        // Not the one on the path: in an agent's shell that is a wrapper, which would look for the next git and find this one.
        const real = join(git(f.home, '--exec-path'), 'git');
        writeFileSync(
            join(bin, 'git'),
            `#!/bin/sh\ncase " $* " in *" clone "*) for last in "$@"; do :; done; GIT_ALLOW_PROTOCOL=file exec '${real}' clone -q '${f.repo}' "$last";; esac\nexec '${real}' "$@"\n`,
            { mode: 0o755 }
        );
        const path = process.env.PATH;
        process.env.PATH = `${bin}:${path}`;
        cleanup.push(() => {
            process.env.PATH = path;
        });
    };
    return { ...f, managed, run, fakeRemote, hasManagedClone: () => existsSync(join(managed, 'folders')) };
}

test('a run clones into the reset location instead of using the former checkout', async () => {
    const f = await runFixture();
    await f.place([f.cloud]);
    const { path } = await f.folders.reset({
        ...input,
        spaceName: 'Cloud',
        folders: [{ ...f.cloud, previousPath: f.repo }],
    });
    f.fakeRemote();
    await f.run([f.cloud]);

    expect(f.paths()).toEqual([join(f.spaceDirectory, 'repo')]);
    expect(existsSync(join(path, '.git'))).toBe(true);
    expect(existsSync(join(f.repo, '.git'))).toBe(true);
});

test('a run from another device works in the checkout that is on the disk', async () => {
    const f = await runFixture();
    const ensured = await f.run([f.cloud]);

    expect(ensured.projectId).toBe(f.worker.projectOf('backend', 'space')!);
    expect(ensured.folders).toMatchObject([{ backendFolderId: 'cloud' }]);
    expect(f.paths()).toEqual([f.repo]);
    expect(f.worker.folderLinks('backend', 'space')).toMatchObject([{ rootPath: f.repo, origin: 'found' }]);
    expect(await f.run([f.cloud])).toEqual(ensured);
    expect(f.hasManagedClone()).toBe(false);
});

test('a managed checkout is used again when its folder has former addresses', async () => {
    const f = await runFixture();
    await new WorkspaceProvisioner(
        f.managed,
        [],
        async (cwd, _url, destination) => void git(cwd, 'clone', '-q', f.repo, destination)
    ).prepare({
        backendId: 'backend',
        spaceId: 'space',
        folders: [{ id: f.cloud.id, git: f.cloud.git }],
        workspace: { mode: 'root' },
    });
    const moved = { ...f.cloud.git, previous: ['https://old.test/team/repo.git'] };
    expect((await f.run([{ ...f.cloud, git: moved }], false)).folders).toMatchObject([{ backendFolderId: f.cloud.id }]);
});

test('a run from another device works in the checkout of a Space made on this machine', async () => {
    const f = await runFixture();
    const { project } = f.h.ok('project.add', { name: 'Mine', folders: [f.repo] }) as { project: { id: string } };
    f.worker.link(project.id, 'backend', 'space');

    expect((await f.run([f.cloud])).projectId).toBe(project.id);
    expect(f.paths()).toEqual([f.repo]);
    expect(f.worker.folderLinks('backend', 'space')).toMatchObject([{ rootPath: f.repo, origin: 'own' }]);
    expect(f.hasManagedClone()).toBe(false);
});

test('a run without a checkout clones into the folder of the Space, not into a checkout of another one', async () => {
    const f = await runFixture();
    f.h.ok('project.add', { name: 'Mine', folders: [f.repo] });
    f.fakeRemote();
    await f.run([f.cloud]);

    expect(f.paths()).toEqual([join(f.spaceDirectory, 'repo')]);
    expect(existsSync(join(f.spaceDirectory, 'repo', '.git'))).toBe(true);
    expect(f.hasManagedClone()).toBe(false);
});

test('a run of somebody else never takes a checkout of the owner', async () => {
    const f = await runFixture();
    // It gets a clone of its own, and the address of this Space is not a real one.
    await expect(f.run([f.cloud], false)).rejects.toThrow('Git could not clone this repository');
    expect(f.worker.folderLinks('backend', 'space')).toEqual([]);
    expect(f.paths()).toEqual([]);
});

test('a run clones again into the place of a checkout that is gone from the disk', async () => {
    const f = await runFixture();
    f.fakeRemote();
    const more = makeRepo(f.home, 'more');
    git(more, 'remote', 'add', 'origin', f.other.git.url);
    await f.run([f.other]);
    rmSync(more, { recursive: true });

    await f.run([f.other]);
    expect(f.paths()).toEqual([more]);
    expect(existsSync(join(more, '.git'))).toBe(true);
    expect(f.hasManagedClone()).toBe(false);
});

test('a run in one of two folders with the same repository leaves the checkout of the other one alone', async () => {
    const f = await runFixture();
    f.fakeRemote();
    await f.run([f.cloud]);
    await f.run([{ ...f.cloud, id: 'twin' }]);

    expect(f.paths()).toEqual([f.repo, join(f.spaceDirectory, 'repo')]);
    expect(f.hasManagedClone()).toBe(false);
});

/** A run in the owner's Personal Space from another device, on a machine with a personal project of its own. */
async function personalFixture() {
    const f = await runFixture();
    const ensurer = new WorkerSpaceEnsurer(f.h.daemon.services, f.worker, f.managed, f.folders);
    const folder = { id: 'cloud_personal', name: 'Personal', git: null };
    const run = (folders: SpaceEnsurePayload['folders'] = [folder], flags: Partial<SpaceEnsurePayload> = {}) =>
        ensurer.ensure(f.membership, {
            spaceId: 'space',
            spaceName: 'Personal',
            folders,
            owner: true,
            personal: true,
            ...flags,
        });
    const project = f.h.personal;
    const main = project.folders[0]!;
    return { ...f, folder, run, project, main };
}

test('a run in the Personal Space works in the personal project of the machine', async () => {
    const f = await personalFixture();
    const ensured = await f.run();

    expect(ensured).toEqual({
        projectId: f.project.id,
        folders: [{ id: f.main.id, backendFolderId: 'cloud_personal', name: 'Personal' }],
    });
    expect(await Promise.all([f.run(), f.run()])).toEqual([ensured, ensured]);
    expect(f.paths()).toEqual([f.main.path]);
    expect(f.worker.projectLinks()).toEqual([{ projectId: f.project.id, backendId: 'backend', spaceId: 'space' }]);
});

test('a Personal Space without folders, or with one of another name, works in the main personal folder', async () => {
    const f = await personalFixture();
    expect(await f.run([])).toEqual({ projectId: f.project.id, folders: [] });
    const notes = realpathSync(tempDir('Notes'));
    f.h.ok('project.update', { projectId: f.project.id, folders: [{ id: f.main.id }, { path: notes }] });

    const ensured = await f.run([f.folder, { id: 'known', name: basename(notes), git: null }, f.notes]);
    expect(ensured.folders.map(item => [item.backendFolderId, item.id === f.main.id])).toEqual([
        ['cloud_personal', true],
        ['known', false],
        ['notes', true],
    ]);
    expect(f.paths()).toEqual([f.main.path, notes]);
});

test('a folder with a repository joins the personal project like in any Space', async () => {
    const f = await personalFixture();
    const ensured = await f.run([f.cloud]);

    expect(ensured.projectId).toBe(f.project.id);
    expect(f.paths()).toEqual([f.main.path, f.repo]);
});

test('the personal folder is made again when it is gone from the disk', async () => {
    const f = await personalFixture();
    const ensured = await f.run();
    f.h.config.personalDir = f.main.path;
    rmSync(f.main.path, { recursive: true });

    expect(await f.run()).toEqual(ensured);
    expect(existsSync(f.main.path)).toBe(true);
});

test('a personal project of another Space stays there, and this Space gets a managed folder', async () => {
    const f = await personalFixture();
    f.worker.link(f.project.id, 'backend', 'another');
    const ensured = await f.run();

    expect(ensured.projectId).not.toBe(f.project.id);
    expect(ensured.folders).toMatchObject([{ backendFolderId: 'cloud_personal' }]);
    expect(f.paths()).toEqual([join(realpathSync(f.managed), 'spaces', 'backend', 'space')]);
    expect(f.worker.linkOf(f.project.id)?.spaceId).toBe('another');
    expect(await f.run()).toEqual(ensured);
});

test('a personal project taken over by another Space leaves this one a folder of its own', async () => {
    const f = await personalFixture();
    await f.run();
    f.worker.link(f.project.id, 'backend', 'another');

    expect((await f.run()).projectId).not.toBe(f.project.id);
    expect(f.paths()).not.toContain(f.main.path);
    expect(f.worker.linkOf(f.project.id)?.spaceId).toBe('another');
});

test('nobody but the owner gets the personal project, and another Space needs a mapping', async () => {
    const f = await personalFixture();
    const refusal = 'This folder needs an explicit machine mapping';
    await expect(f.run([f.folder], { owner: false })).rejects.toThrow(refusal);
    await expect(f.run([f.folder], { personal: false })).rejects.toThrow(refusal);
    expect(f.worker.projectLinks()).toEqual([]);
    expect(f.worker.folderLinks('backend', 'space')).toEqual([]);
});
