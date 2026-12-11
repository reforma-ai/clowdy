import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { workerStoreFor } from '../src/backend/client';
import { WriteEnvironment } from '../src/git/writeEnv';
import { Glab } from '../src/gitlab/glab';
import { closeFixtures, fixture } from './backend-workspace-fixture';
import { cleanTempDirs, git, makeRepo, tempDir } from './helpers';

import type { GitChangedFile } from '@clowdy/protocol';

/**
 * Local Git and worktree actions of the Changes and worktree views through an enrolled machine session, against
 * disposable repositories only. Each action is compared with the native daemon's own answer where the two can be
 * asked the same question, and the repository is checked for exactly one effect per request.
 */

/** The person's own git configuration (which may sign and ask for a fingerprint) stays out of these repositories. */
const ISOLATED = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const saved: Record<string, string | undefined> = {};
beforeAll(() => {
    for (const [key, value] of Object.entries(ISOLATED)) {
        saved[key] = process.env[key];
        process.env[key] = value;
    }
});
afterAll(() => {
    for (const [key, value] of Object.entries(saved))
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    cleanTempDirs();
});
afterEach(closeFixtures);

const gitEnvironment = () =>
    new WriteEnvironment({ env: () => ({ ...process.env, ...ISOLATED, SHELL: '/usr/bin/true' }) });

const json = (body: unknown, method = 'POST'): RequestInit => ({
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
});

async function setup() {
    // No `glab` of the machine: a branch deletion forgets the pull request kept for the place, which asks it otherwise.
    const f = await fixture({
        gitEnvironment: gitEnvironment(),
        glab: new Glab({ env: () => ({ PATH: '' }), fallbackPaths: [] }),
    });
    const path = makeRepo(tempDir('workspace-git'));
    git(path, 'config', 'user.name', 'Test');
    git(path, 'config', 'user.email', 'test@example.com');
    git(path, 'config', 'commit.gpgsign', 'false');
    const { project } = f.h.ok('project.add', { folders: [path] });
    const projectId = project.id as string;
    const folderId = project.folders[0].id as string;
    const P = `projects/${projectId}`;
    /** One request through the machine session, as the client sends it. */
    const remote = async (target: string, init?: RequestInit) => {
        const response = await f.remote(f.client.token, f.session.id, target, init?.method ?? 'GET', init);
        return { status: response.status, body: await response.json() };
    };
    /** The same request to the native daemon. */
    const native = async (target: string, init?: RequestInit) => {
        const response = await f.h.fetch(`/v1/${target}`, init);
        return { status: response.status, body: await response.json() };
    };
    const commits = () => Number(git(path, 'rev-list', '--all', '--count'));
    return { f, path, projectId, folderId, P, remote, native, commits };
}

test('the session offers the local repository writes', async () => {
    const { f } = await setup();
    for (const operation of <const>[
        'git-commit',
        'git-discard',
        'git-init',
        'git-switch',
        'git-branch-create',
        'git-branch-delete',
        'git-stash',
        'git-viewed-set',
        'git-viewed-clear',
    ])
        expect(f.session.operations).toContain(operation);
});

test('viewed marks, commit and discard keep native results and change the repository once', async () => {
    const { path, folderId, P, remote, native, commits } = await setup();
    writeFileSync(join(path, 'README.md'), '# Changed\n');
    writeFileSync(join(path, 'new.txt'), 'new\n');

    const changesTarget = `${P}/git/changes?folderId=${folderId}&scope=uncommitted`;
    const changes = await remote(changesTarget);
    expect(changes).toEqual(await native(changesTarget));
    const readme = (changes.body.files as GitChangedFile[]).find(file => file.path === 'README.md')!;

    // Viewed marks.
    const mark = { folderId, scope: 'uncommitted', path: 'README.md', revision: readme.revision };
    expect(await remote(`${P}/git/viewed`, json(mark))).toEqual({
        status: 200,
        body: { path: 'README.md', revision: readme.revision },
    });
    const viewedTarget = `${P}/git/viewed?folderId=${folderId}&scope=uncommitted`;
    expect(await remote(viewedTarget)).toEqual(await native(viewedTarget));
    expect((await native(viewedTarget)).body).toHaveLength(1);
    expect(
        await remote(`${P}/git/viewed?folderId=${folderId}&scope=uncommitted&path=README.md`, { method: 'DELETE' })
    ).toEqual({ status: 200, body: { ok: true } });
    expect((await native(viewedTarget)).body).toEqual([]);

    // Commit one of the two files: exactly one commit, the other file still changed.
    const before = commits();
    const commit = await remote(`${P}/git/commit`, json({ folderId, paths: ['README.md'], message: 'Change readme' }));
    expect(commit.status).toBe(200);
    expect(commit.body).toMatchObject({ subject: 'Change readme' });
    expect(commits()).toBe(before + 1);
    expect(git(path, 'rev-parse', 'HEAD')).toBe(commit.body.sha);
    expect(git(path, 'status', '--porcelain')).toBe('?? new.txt');

    // The same request again finds nothing to commit: the native refusal, not a second commit.
    const again = await remote(`${P}/git/commit`, json({ folderId, paths: ['README.md'], message: 'Change readme' }));
    expect(again).toEqual(
        await native(`${P}/git/commit`, json({ folderId, paths: ['README.md'], message: 'Change readme' }))
    );
    expect(again.status).toBeGreaterThanOrEqual(400);
    expect(commits()).toBe(before + 1);

    // Discard: a tracked edit is restored, an untracked file is removed.
    writeFileSync(join(path, 'README.md'), '# Edited again\n');
    const discard = await remote(`${P}/git/discard`, json({ folderId, paths: ['README.md', 'new.txt'] }));
    expect(discard.status).toBe(200);
    expect(readFileSync(join(path, 'README.md'), 'utf8')).toBe('# Changed\n');
    expect(existsSync(join(path, 'new.txt'))).toBe(false);
    expect(git(path, 'status', '--porcelain')).toBe('');
    // Discarding a file with no change is the native refusal.
    expect(await remote(`${P}/git/discard`, json({ folderId, paths: ['README.md'] }))).toEqual(
        await native(`${P}/git/discard`, json({ folderId, paths: ['README.md'] }))
    );

    // Out-of-policy bodies are refused before they reach the machine.
    for (const body of [
        { folderId, paths: ['../outside'], message: 'x' },
        { folderId, paths: ['README.md'], message: 'x', amend: true },
    ])
        expect((await remote(`${P}/git/commit`, json(body))).status).toBe(400);
    expect(commits()).toBe(before + 1);
});

test('branch create, switch, delete and managed stashes keep native guards', async () => {
    const { path, folderId, P, remote, native } = await setup();
    const branches = `${P}/git/branches?folderId=${folderId}`;

    const createdBranch = await remote(
        `${P}/git/branch-create`,
        json({ folderId, branch: 'feature', create: { start: 'current' } })
    );
    expect(createdBranch).toMatchObject({ status: 200 });
    expect(git(path, 'branch', '--list', 'feature')).toContain('feature');
    expect(await remote(branches)).toEqual(await native(branches));
    // Creating it again is the native refusal.
    const duplicate = { folderId, branch: 'feature', create: { start: 'current' } };
    expect(await remote(`${P}/git/branch-create`, json(duplicate))).toEqual(
        await native(`${P}/git/branch-create`, json(duplicate))
    );

    // A dirty tree is refused without an explicit policy, and nothing moves.
    writeFileSync(join(path, 'README.md'), '# Work in progress\n');
    const refused = await remote(`${P}/git/switch`, json({ folderId, branch: 'feature' }));
    expect(refused).toEqual(await native(`${P}/git/switch`, json({ folderId, branch: 'feature' })));
    expect(refused.status).toBe(409);
    expect(git(path, 'branch', '--show-current')).toBe('main');

    // `leave` keeps the work as the branch's managed stash.
    expect((await remote(`${P}/git/switch`, json({ folderId, branch: 'feature', dirtyPolicy: 'leave' }))).status).toBe(
        200
    );
    expect(git(path, 'branch', '--show-current')).toBe('feature');
    expect(git(path, 'status', '--porcelain')).toBe('');
    const list = await remote(`${P}/git/stash`, json({ folderId, action: 'list' }));
    expect(list).toEqual(await native(`${P}/git/stash`, json({ folderId, action: 'list' })));
    const [stash] = list.body.stashes as { branch: string; oid: string }[];
    expect(stash.branch).toBe('main');
    const diff = await remote(`${P}/git/stash`, json({ folderId, action: 'diff', ...stash }));
    expect(diff).toEqual(await native(`${P}/git/stash`, json({ folderId, action: 'diff', ...stash })));
    expect(diff.body.diff).toContain('+# Work in progress');

    // Restoring on another branch is the native refusal and keeps the snapshot.
    const misplaced = await remote(`${P}/git/stash`, json({ folderId, action: 'restore', ...stash }));
    expect(misplaced.status).toBe(409);
    expect((await native(`${P}/git/stash`, json({ folderId, action: 'list' }))).body.stashes).toHaveLength(1);

    expect((await remote(`${P}/git/switch`, json({ folderId, branch: 'main' }))).status).toBe(200);
    expect((await remote(`${P}/git/stash`, json({ folderId, action: 'restore', ...stash }))).status).toBe(200);
    expect(readFileSync(join(path, 'README.md'), 'utf8')).toBe('# Work in progress\n');
    expect((await native(`${P}/git/stash`, json({ folderId, action: 'list' }))).body).toEqual({ stashes: [] });

    // A stash that no longer exists: delete is the native refusal, not a retry.
    const gone = await remote(`${P}/git/stash`, json({ folderId, action: 'delete', ...stash }));
    expect(gone).toEqual(await native(`${P}/git/stash`, json({ folderId, action: 'delete', ...stash })));
    expect(gone.status).toBe(409);

    // Delete a local branch: the preview pins its tip, and a tip that moved since is refused.
    git(path, 'stash', 'push', '-u', '-m', 'test');
    const preview = await remote(`${P}/git/branch-delete`, json({ folderId, action: 'preview', branch: 'feature' }));
    expect(preview).toEqual(
        await native(`${P}/git/branch-delete`, json({ folderId, action: 'preview', branch: 'feature' }))
    );
    const localCommit = preview.body.localCommit as string;
    git(path, 'checkout', '-q', 'feature');
    git(path, 'commit', '-q', '--allow-empty', '-m', 'Moved');
    git(path, 'checkout', '-q', 'main');
    const stale = await remote(
        `${P}/git/branch-delete`,
        json({ folderId, action: 'delete', branch: 'feature', localCommit, localUnmerged: true })
    );
    expect(stale.status).toBe(409);
    expect(git(path, 'branch', '--list', 'feature')).toContain('feature');
    const fresh = await remote(`${P}/git/branch-delete`, json({ folderId, action: 'preview', branch: 'feature' }));
    const deleted = await remote(
        `${P}/git/branch-delete`,
        json({
            folderId,
            action: 'delete',
            branch: 'feature',
            localCommit: fresh.body.localCommit,
            ...(fresh.body.localUnmerged && { localUnmerged: true }),
        })
    );
    expect(deleted.status).toBe(200);
    expect(git(path, 'branch', '--list', 'feature')).toBe('');

    // Deleting on origin pushes with the machine's credentials: not part of the local relay.
    const sha = 'a'.repeat(40);
    expect(
        (
            await remote(
                `${P}/git/branch-delete`,
                json({ folderId, action: 'delete', branch: 'main', originCommit: sha })
            )
        ).status
    ).toBe(400);
    expect((await remote(`${P}/git/push`, json({ folderId }))).status).toBe(400);
    expect((await remote(`${P}/git/merge`, json({ folderId }))).status).toBe(400);
});

test('init makes a plain folder a repository once', async () => {
    const { f, remote, native } = await setup();
    const plain = join(tempDir('workspace-plain'), 'plain');
    mkdirSync(plain);
    const { project } = f.h.ok('project.add', { folders: [plain] });
    const target = `projects/${project.id}/git/init`;
    const body = { folderId: project.folders[0].id };
    const made = await remote(target, json(body));
    expect(made.status).toBe(200);
    expect(made.body).toMatchObject({ branch: 'main' });
    expect(Number(git(plain, 'rev-list', '--all', '--count'))).toBe(1);
    const again = await remote(target, json(body));
    expect(again).toEqual(await native(target, json(body)));
    expect(again.status).toBe(409);
    expect(Number(git(plain, 'rev-list', '--all', '--count'))).toBe(1);
});

test('worktree creation, fresh inspection and removal keep confirmation and drift guards', async () => {
    const { path, projectId, folderId, P, remote, native } = await setup();
    let sequence = 0;
    const command = async (type: string, fields: Record<string, unknown>) =>
        remote('commands', json({ type, requestId: `workspace-git-${++sequence}`, ...fields }));

    const created = await command('workspace.create', { projectId, folderId, branchName: 'tree' });
    expect(created.status).toBe(200);
    const tree = created.body.data.path as string;
    expect(existsSync(tree)).toBe(true);

    const inspect = `${P}/worktrees?fresh=1&folderId=${folderId}&path=${encodeURIComponent(tree)}`;
    const read = await remote(inspect);
    expect(read).toEqual(await native(inspect));
    const row = read.body[0].worktrees.find((w: { path: string }) => w.path === tree);
    expect(row).toMatchObject({ changes: 0, main: false });

    // A dirty tree is refused without the explicit discard; the files stay.
    writeFileSync(join(tree, 'dirty.txt'), 'dirty\n');
    const dirty = await command('workspace.remove', { projectId, folderId, path: tree });
    expect(dirty.status).toBe(409);
    expect(existsSync(join(tree, 'dirty.txt'))).toBe(true);
    expect((await remote(inspect)).body[0].worktrees.find((w: { path: string }) => w.path === tree).changes).toBe(1);

    // A branch deletion pinned to a tip that moved since the confirmation is refused.
    const branch = git(tree, 'branch', '--show-current');
    const confirmed = git(tree, 'rev-parse', 'HEAD');
    git(
        tree,
        ...['-c', 'user.name=Test', '-c', 'user.email=test@example.com'],
        'commit',
        '-q',
        '--allow-empty',
        '-m',
        'Drift'
    );
    const drift = await command('workspace.remove', {
        projectId,
        folderId,
        path: tree,
        discard: true,
        deleteBranch: true,
        expectedBranch: { name: branch, commit: confirmed },
    });
    expect(drift.status).toBe(409);
    expect(existsSync(tree)).toBe(true);

    // The explicit confirmation with the current tip removes the tree and its branch, once.
    const removal = {
        projectId,
        folderId,
        path: tree,
        discard: true,
        deleteBranch: true,
        expectedBranch: { name: branch, commit: git(tree, 'rev-parse', 'HEAD') },
    };
    const removed = await command('workspace.remove', removal);
    expect(removed.status).toBe(200);
    expect(removed.body.data).toMatchObject({ branchDeleted: true });
    expect(existsSync(tree)).toBe(false);
    expect(git(path, 'branch', '--list', branch)).toBe('');
    // The same request ID answers the recorded result; a new one finds nothing to remove.
    const replay = await remote(
        'commands',
        json({ type: 'workspace.remove', requestId: removed.body.requestId, ...removal })
    );
    expect(replay.body).toEqual(removed.body);
    const after = await command('workspace.remove', removal);
    expect(after.body).toMatchObject({ ok: false });
    expect(after.body).toEqual({
        ...(await native('commands', json({ type: 'workspace.remove', requestId: after.body.requestId, ...removal })))
            .body,
    });
});

test('repository writes on a backend-linked project are refused through the machine session only', async () => {
    const { f, path, projectId, folderId, P, remote, native, commits } = await setup();
    workerStoreFor(f.h.config.dataDir).link(projectId, f.session.backendId, 'space_fixture');
    writeFileSync(join(path, 'README.md'), '# Linked\n');
    const before = commits();
    for (const [target, body, method] of [
        [`${P}/git/commit`, { folderId, paths: ['README.md'], message: 'x' }, 'POST'],
        [`${P}/git/discard`, { folderId, paths: ['README.md'] }, 'POST'],
        [`${P}/git/init`, { folderId }, 'POST'],
        [`${P}/git/switch`, { folderId, branch: 'main' }, 'POST'],
        [`${P}/git/branch-create`, { folderId, branch: 'x', create: { start: 'current' } }, 'POST'],
        [`${P}/git/branch-delete`, { folderId, action: 'preview', branch: 'main' }, 'POST'],
        [`${P}/git/stash`, { folderId, action: 'list' }, 'POST'],
        [`${P}/git/viewed`, { folderId, scope: 'uncommitted', path: 'README.md', revision: 'abc' }, 'POST'],
    ] as const) {
        const answer = await remote(target, json(body, method));
        expect(answer.status).toBe(403);
        expect(answer.body).toMatchObject({ ok: false, error: { code: 'unauthorized' } });
    }
    expect((await remote(`${P}/git/viewed?folderId=${folderId}&path=README.md`, { method: 'DELETE' })).status).toBe(
        403
    );
    expect(commits()).toBe(before);
    expect(readFileSync(join(path, 'README.md'), 'utf8')).toBe('# Linked\n');
    expect(git(path, 'branch', '--list', 'x')).toBe('');
    // The native door on the machine itself is unchanged.
    expect((await native(`${P}/git/commit`, json({ folderId, paths: ['README.md'], message: 'Local' }))).status).toBe(
        200
    );
});

test('a removal that disposes of a backend-routed chat is refused', async () => {
    const { f, projectId, folderId, remote } = await setup();
    const created = await remote(
        'commands',
        json({ type: 'workspace.create', requestId: 'routed-tree-1', projectId, folderId, branchName: 'routed' })
    );
    const tree = created.body.data.path as string;
    const made = await f.h.fetch(
        '/v1/commands',
        json({
            type: 'chat.create',
            requestId: 'routed-chat-1',
            projectId,
            folderId,
            workspace: { mode: 'existing', path: tree },
        })
    );
    const { chat } = ((await made.json()) as { data: { chat: { id: string } } }).data;
    workerStoreFor(f.h.config.dataDir).linkChat({
        backendId: f.session.backendId,
        chatId: 'backend-chat',
        localChatId: chat.id,
        projectId,
    });
    const removal = {
        type: 'workspace.remove',
        projectId,
        folderId,
        path: tree,
        chatDisposition: 'archive',
    };
    // Without the confirmed chats the body is out of policy; with them the routed chat is refused.
    expect((await remote('commands', json({ ...removal, requestId: 'routed-tree-2' }))).status).toBe(400);
    const refused = await remote(
        'commands',
        json({ ...removal, requestId: 'routed-tree-3', expectedChatIds: [chat.id] })
    );
    expect(refused.status).toBe(403);
    expect(existsSync(tree)).toBe(true);
});
