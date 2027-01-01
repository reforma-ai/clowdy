import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { type ActorContext, LOCAL_OWNER_ACTOR } from '../src/actor';
import { executeCommandAsync } from '../src/commands';
import { writeGitAutoSync, writeGitAutoUpdateInterval, writeGitSmartMode } from '../src/db/appSettings';
import { getChat } from '../src/db/chats';
import { listWorkspacesOfProject } from '../src/db/workspaces';
import { lastFetchedAt } from '../src/git/lastFetch';
import { intervalMsFor, sameOriginEndpoint, WorktreeAutoUpdate } from '../src/maintenance/worktreeAutoUpdate';
import {
    cleanTempDirs,
    command,
    GateEngine,
    gateEngines,
    git,
    type Harness,
    makeRepo,
    startHarness,
    tempDir,
    waitFor,
} from './helpers';

const harnesses: Harness[] = [];

afterEach(async () => {
    for (const h of harnesses.splice(0)) await h.stop();
    await cleanTempDirs();
});

function configureIdentity(repo: string): void {
    git(repo, 'config', 'user.name', 'Test');
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'commit.gpgsign', 'false');
}

function makeOriginRepo(parent: string, name = 'repo'): { repo: string; origin: string } {
    const origin = join(parent, `${name}-origin.git`);
    mkdirSync(origin, { recursive: true });
    git(origin, 'init', '-q', '--bare', '-b', 'main');

    const repo = makeRepo(parent, name);
    configureIdentity(repo);
    git(repo, 'remote', 'add', 'origin', origin);
    git(repo, 'push', '-q', '-u', 'origin', 'main');
    git(repo, 'remote', 'set-head', 'origin', 'main');
    return { repo, origin };
}

function pushToOrigin(origin: string, branch: string, files: Record<string, string>, message: string): string {
    const scratch = tempDir('auto-update-push');
    git(scratch, 'clone', '-q', '--branch', branch, origin, '.');
    configureIdentity(scratch);
    for (const [file, content] of Object.entries(files)) {
        const path = join(scratch, file);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, content);
    }
    git(scratch, 'add', '.');
    git(scratch, 'commit', '-q', '-m', message);
    git(scratch, 'push', '-q', 'origin', branch);
    return git(scratch, 'rev-parse', 'HEAD');
}

function hasMergeHead(cwd: string): boolean {
    const result = Bun.spawnSync(['git', 'rev-parse', '-q', '--verify', 'MERGE_HEAD'], {
        cwd,
        env: process.env,
        stdout: 'pipe',
        stderr: 'pipe',
    });
    return result.exitCode === 0 && result.stdout.toString().trim() !== '';
}

async function openOriginProject(h: Harness, name = 'repo') {
    const { repo, origin } = makeOriginRepo(h.config.projectsDir, name);
    const { project } = h.ok('project.add', { folders: [repo] });
    return {
        project,
        folder: project.folders[0],
        repo: project.folders[0].path as string,
        origin,
    };
}

async function createWorktree(h: Harness, projectId: string, folderId: string, branchName: string) {
    const created = await h.okAsync('workspace.create', { projectId, folderId, branchName });
    const record = listWorkspacesOfProject(h.store.db, projectId).find(item => item.path === created.path);
    if (!record) throw new Error(`Workspace record not found for ${created.path}`);
    return record;
}

describe('WorktreeAutoUpdate', () => {
    test('maps auto-update intervals to milliseconds', () => {
        expect(intervalMsFor('off')).toBeUndefined();
        expect(intervalMsFor('15m')).toBe(15 * 60_000);
        expect(intervalMsFor('30m')).toBe(30 * 60_000);
        expect(intervalMsFor('1h')).toBe(60 * 60_000);
        expect(intervalMsFor('4h')).toBe(4 * 60 * 60_000);
        expect(intervalMsFor('24h')).toBe(24 * 60 * 60_000);
    });

    test('fast-forwards clean idle main checkout on main from origin/main and emits git.changed', async () => {
        const h = await startHarness();
        harnesses.push(h);
        const { project, folder, repo, origin } = await openOriginProject(h);

        const upstreamTip = pushToOrigin(origin, 'main', { 'remote.txt': 'fresh\n' }, 'Add remote file');
        const cursorBefore = h.events().at(-1)?.cursor ?? 0;

        const updater = new WorktreeAutoUpdate(h.daemon.services);
        await updater.sweep();

        expect(git(repo, 'rev-parse', 'HEAD')).toBe(upstreamTip);
        expect(readFileSync(join(repo, 'remote.txt'), 'utf8')).toBe('fresh\n');
        expect(await lastFetchedAt(repo)).toBeDefined();

        const gitEvents = h
            .events(cursorBefore)
            .filter(event => event.projectId === project.id && event.data.type === 'git.changed');
        expect(gitEvents.length).toBe(1);
        expect(gitEvents[0]?.data).toEqual({ type: 'git.changed', folderId: folder.id });
    });

    test('merges origin/main into main checkout on feature branch cleanly, advances unchecked-out main, and skips on conflict', async () => {
        const h = await startHarness();
        harnesses.push(h);
        const { repo, origin } = await openOriginProject(h);

        git(repo, 'switch', '-q', '-c', 'feature-main');
        writeFileSync(join(repo, 'feature.txt'), 'feature work\n');
        git(repo, 'add', 'feature.txt');
        git(repo, 'commit', '-q', '-m', 'Feature commit');
        const featureBefore = git(repo, 'rev-parse', 'HEAD');

        const originCommit1 = pushToOrigin(
            origin,
            'main',
            { 'upstream.txt': 'from origin\n' },
            'Upstream clean change'
        );

        const updater = new WorktreeAutoUpdate(h.daemon.services);
        await updater.sweep();

        const featureAfter = git(repo, 'rev-parse', 'HEAD');
        expect(featureAfter).not.toBe(featureBefore);
        expect(git(repo, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ')).toEqual([
            featureAfter,
            featureBefore,
            originCommit1,
        ]);
        expect(readFileSync(join(repo, 'upstream.txt'), 'utf8')).toBe('from origin\n');
        expect(readFileSync(join(repo, 'feature.txt'), 'utf8')).toBe('feature work\n');
        // Unchecked-out local main was also fast-forwarded to origin/main.
        expect(git(repo, 'rev-parse', 'refs/heads/main')).toBe(originCommit1);
        expect(hasMergeHead(repo)).toBe(false);

        // Now create a conflicting change on origin/main touching feature.txt.
        const originConflict = pushToOrigin(
            origin,
            'main',
            { 'feature.txt': 'conflicting origin\n' },
            'Conflict on main'
        );

        await updater.sweep();

        // Main checkout feature branch was skipped cleanly without leaving MERGE_HEAD or modifying files.
        expect(git(repo, 'rev-parse', 'HEAD')).toBe(featureAfter);
        expect(hasMergeHead(repo)).toBe(false);
        expect(git(repo, 'status', '--porcelain')).toBe('');
        expect(readFileSync(join(repo, 'feature.txt'), 'utf8')).toBe('feature work\n');
        // Unchecked-out local main still advanced to origin/main.
        expect(git(repo, 'rev-parse', 'refs/heads/main')).toBe(originConflict);
    });

    test('fast-forwards active worktree with ahead === 0 and emits git.changed with workspaceId', async () => {
        const h = await startHarness();
        harnesses.push(h);
        const { project, folder, origin } = await openOriginProject(h);

        const workspace = await createWorktree(h, project.id, folder.id, 'wt-ff');
        // Attach an unarchived chat to make it an active worktree.
        await h.okAsync('chat.create', {
            projectId: project.id,
            folderId: folder.id,
            workspace: { mode: 'existing', path: workspace.path },
        });

        const upstreamTip = pushToOrigin(origin, 'main', { 'new-from-main.txt': 'hello\n' }, 'Upstream commit');
        const cursorBefore = h.events().at(-1)?.cursor ?? 0;

        const updater = new WorktreeAutoUpdate(h.daemon.services);
        await updater.sweep();

        expect(git(workspace.path, 'rev-parse', 'HEAD')).toBe(upstreamTip);
        expect(readFileSync(join(workspace.path, 'new-from-main.txt'), 'utf8')).toBe('hello\n');

        const wtEvents = h
            .events(cursorBefore)
            .filter(
                event =>
                    event.projectId === project.id &&
                    event.data.type === 'git.changed' &&
                    event.data.workspaceId === workspace.id
            );
        expect(wtEvents.length).toBe(1);
        expect(wtEvents[0]?.data).toEqual({
            type: 'git.changed',
            folderId: folder.id,
            workspaceId: workspace.id,
        });
    });

    test('pulls and merges the base without pushing when Sync is disabled', async () => {
        const h = await startHarness();
        harnesses.push(h);
        const { project, folder, origin } = await openOriginProject(h);

        writeGitAutoSync(h.store.db, false);
        const workspace = await createWorktree(h, project.id, folder.id, 'wt-merge');
        await h.okAsync('chat.create', {
            projectId: project.id,
            folderId: folder.id,
            workspace: { mode: 'existing', path: workspace.path },
        });

        const branch = workspace.branch!;
        writeFileSync(join(workspace.path, 'local.txt'), 'worktree work\n');
        git(workspace.path, 'add', 'local.txt');
        git(workspace.path, 'commit', '-q', '-m', 'Worktree local commit');
        git(workspace.path, 'push', '-q', '-u', 'origin', branch);
        const peer = pushToOrigin(origin, branch, { 'peer.txt': 'from the published branch\n' }, 'Peer change');

        const upstreamTip = pushToOrigin(origin, 'main', { 'base.txt': 'upstream\n' }, 'Upstream commit');

        const updater = new WorktreeAutoUpdate(h.daemon.services);
        await updater.sweep();

        const localAfter = git(workspace.path, 'rev-parse', 'HEAD');
        expect(localAfter).not.toBe(peer);
        expect(git(workspace.path, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ')).toEqual([
            localAfter,
            peer,
            upstreamTip,
        ]);
        expect(readFileSync(join(workspace.path, 'base.txt'), 'utf8')).toBe('upstream\n');
        expect(readFileSync(join(workspace.path, 'local.txt'), 'utf8')).toBe('worktree work\n');
        expect(git(origin, 'rev-parse', `refs/heads/${branch}`)).toBe(peer);
    });

    test('merges the published branch before its base and pushes the combined history', async () => {
        const h = await startHarness();
        harnesses.push(h);
        const { repo, origin } = await openOriginProject(h);
        git(repo, 'switch', '-q', '-c', 'next');
        git(repo, 'push', '-q', '-u', 'origin', 'next');
        const peer = pushToOrigin(origin, 'next', { 'peer.txt': 'from next\n' }, 'Peer change');
        const base = pushToOrigin(origin, 'main', { 'base.txt': 'from main\n' }, 'Base change');
        writeFileSync(join(repo, 'local.txt'), 'from this checkout\n');
        git(repo, 'add', 'local.txt');
        git(repo, 'commit', '-q', '-m', 'Local change');
        const local = git(repo, 'rev-parse', 'HEAD');

        const updater = new WorktreeAutoUpdate(h.daemon.services);
        await updater.sweep();

        const tip = git(repo, 'rev-parse', 'HEAD');
        expect(git(repo, 'rev-parse', 'HEAD^2')).toBe(base);
        expect(git(repo, 'rev-parse', 'HEAD^1^1', 'HEAD^1^2').split('\n')).toEqual([local, peer]);
        expect(git(origin, 'rev-parse', 'refs/heads/next')).toBe(tip);
        expect(git(repo, 'status', '--porcelain')).toBe('');
    });

    test('pulls a published worktree branch and pushes local work when only the base conflicts', async () => {
        const h = await startHarness();
        harnesses.push(h);
        const { project, folder, origin } = await openOriginProject(h);
        const { path } = await createWorktree(h, project.id, folder.id, 'work');
        const branch = git(path, 'branch', '--show-current');
        git(path, 'push', '-q', '-u', 'origin', branch);
        const peer = pushToOrigin(origin, branch, { 'peer.txt': 'from work\n' }, 'Peer change');
        pushToOrigin(origin, 'main', { 'README.md': 'base edit\n' }, 'Base change');
        writeFileSync(join(path, 'README.md'), 'local edit\n');
        git(path, 'commit', '-qam', 'Local change');
        const local = git(path, 'rev-parse', 'HEAD');

        await new WorktreeAutoUpdate(h.daemon.services).sweep();

        const tip = git(path, 'rev-parse', 'HEAD');
        expect(git(path, 'rev-parse', 'HEAD^1', 'HEAD^2').split('\n')).toEqual([local, peer]);
        expect(git(origin, 'rev-parse', `refs/heads/${branch}`)).toBe(tip);
        expect(git(path, 'status', '--porcelain')).toBe('');
        expect(hasMergeHead(path)).toBe(false);
    });

    test('leaves an upstream conflict to the user without merging the base or pushing', async () => {
        const h = await startHarness();
        harnesses.push(h);
        const { repo, origin } = await openOriginProject(h);
        git(repo, 'switch', '-q', '-c', 'next');
        git(repo, 'push', '-q', '-u', 'origin', 'next');
        const peer = pushToOrigin(origin, 'next', { 'README.md': 'peer edit\n' }, 'Peer change');
        pushToOrigin(origin, 'main', { 'base.txt': 'from main\n' }, 'Base change');
        writeFileSync(join(repo, 'README.md'), 'local edit\n');
        git(repo, 'commit', '-qam', 'Local change');
        const local = git(repo, 'rev-parse', 'HEAD');

        await new WorktreeAutoUpdate(h.daemon.services).sweep();

        expect(git(repo, 'rev-parse', 'HEAD')).toBe(local);
        expect(git(origin, 'rev-parse', 'refs/heads/next')).toBe(peer);
        expect(git(repo, 'status', '--porcelain')).toBe('');
        expect(hasMergeHead(repo)).toBe(false);
    });

    test('does not recreate a published branch deleted just before the push', async () => {
        const h = await startHarness();
        harnesses.push(h);
        const { repo, origin } = await openOriginProject(h);
        git(repo, 'switch', '-q', '-c', 'next');
        git(repo, 'push', '-q', '-u', 'origin', 'next');
        writeFileSync(join(repo, 'README.md'), 'local edit\n');
        git(repo, 'commit', '-qam', 'Local change');
        const network = h.daemon.services.gitRemote.network;
        const services = {
            ...h.daemon.services,
            gitRemote: Object.assign(Object.create(Object.getPrototypeOf(h.daemon.services.gitRemote)), {
                ...h.daemon.services.gitRemote,
                network: {
                    run: (...args: Parameters<typeof network.run>) => {
                        if (args[1] === 'write') git(origin, 'update-ref', '-d', 'refs/heads/next');
                        return network.run(...args);
                    },
                } as typeof network,
            }),
        };

        await new WorktreeAutoUpdate(services).sweep();

        expect(git(origin, 'for-each-ref', '--format=%(refname)', 'refs/heads/next')).toBe('');
        expect(git(repo, 'status', '--porcelain')).toBe('');
    });

    test('skips push when origin points to a different repository for writes', async () => {
        const h = await startHarness();
        harnesses.push(h);
        const { repo, origin } = await openOriginProject(h);
        const other = tempDir('background-push-url');
        git(other, 'clone', '-q', '--bare', origin, '.');
        git(repo, 'switch', '-q', '-c', 'next');
        git(repo, 'push', '-q', '-u', 'origin', 'next');
        const published = git(repo, 'rev-parse', 'HEAD');
        git(other, 'update-ref', 'refs/heads/next', published);
        git(repo, 'remote', 'set-url', '--push', 'origin', other);
        writeFileSync(join(repo, 'README.md'), 'local edit\n');
        git(repo, 'commit', '-qam', 'Local change');

        await new WorktreeAutoUpdate(h.daemon.services).sweep();

        expect(git(other, 'rev-parse', 'refs/heads/next')).toBe(published);
    });

    test('pushes when origin fetches over HTTPS and pushes over SSH to the same repository', async () => {
        const h = await startHarness();
        harnesses.push(h);
        const { project, folder, repo, origin } = await openOriginProject(h);
        const { path } = await createWorktree(h, project.id, folder.id, 'work');
        const branch = git(path, 'branch', '--show-current');
        git(path, 'push', '-q', '-u', 'origin', branch);
        const base = pushToOrigin(origin, 'main', { 'base.txt': 'from main\n' }, 'Base change');

        git(repo, 'remote', 'set-url', 'origin', 'https://github.com/acme/repo.git');
        git(repo, 'remote', 'set-url', '--push', 'origin', 'git@github.com:acme/repo.git');

        const standIn = 'clowdy-test-origin';
        const network = h.daemon.services.gitRemote.network;
        const services = {
            ...h.daemon.services,
            gitRemote: {
                environment: h.daemon.services.gitRemote.environment,
                network: {
                    run: (_target, _kind, env, run) =>
                        run(
                            [
                                '-c',
                                `remote.${standIn}.url=${origin}`,
                                '-c',
                                `remote.${standIn}.fetch=+refs/heads/*:refs/remotes/origin/*`,
                            ],
                            env,
                            standIn
                        ),
                } as typeof network,
            } as typeof h.daemon.services.gitRemote,
        };

        await new WorktreeAutoUpdate(services).sweep();

        const tip = git(path, 'rev-parse', 'HEAD');
        expect(tip).toBe(base);
        expect(git(origin, 'rev-parse', `refs/heads/${branch}`)).toBe(tip);
        expect(git(path, 'rev-parse', `refs/remotes/origin/${branch}`)).toBe(tip);
    });

    test('pushes when pushInsteadOf rewrites an HTTPS origin to SSH for the same repository', async () => {
        const h = await startHarness();
        harnesses.push(h);
        const { project, folder, repo, origin } = await openOriginProject(h);
        const { path } = await createWorktree(h, project.id, folder.id, 'work-rewrite');
        const branch = git(path, 'branch', '--show-current');
        git(path, 'push', '-q', '-u', 'origin', branch);
        const base = pushToOrigin(origin, 'main', { 'base.txt': 'from main\n' }, 'Base change');

        git(repo, 'remote', 'set-url', 'origin', 'https://github.com/acme/repo.git');
        git(repo, 'config', 'url.git@github.com:.pushInsteadOf', 'https://github.com/');

        const standIn = 'clowdy-test-origin';
        const network = h.daemon.services.gitRemote.network;
        const services = {
            ...h.daemon.services,
            gitRemote: {
                environment: h.daemon.services.gitRemote.environment,
                network: {
                    run: (_target, _kind, env, run) =>
                        run(
                            [
                                '-c',
                                `remote.${standIn}.url=${origin}`,
                                '-c',
                                `remote.${standIn}.fetch=+refs/heads/*:refs/remotes/origin/*`,
                            ],
                            env,
                            standIn
                        ),
                } as typeof network,
            } as typeof h.daemon.services.gitRemote,
        };

        await new WorktreeAutoUpdate(services).sweep();

        const tip = git(path, 'rev-parse', 'HEAD');
        expect(tip).toBe(base);
        expect(git(origin, 'rev-parse', `refs/heads/${branch}`)).toBe(tip);
    });

    test('matches same-repository endpoints across protocols and rejects different or unsafe push URLs', () => {
        expect(
            sameOriginEndpoint('https://github.com/reforma-ai/clowdy.git', 'git@github.com:reforma-ai/clowdy.git')
        ).toBe(true);
        expect(sameOriginEndpoint('https://github.com/Reforma-AI/Clowdy', 'git@github.com:reforma-ai/clowdy.git')).toBe(
            true
        );
        expect(
            sameOriginEndpoint(
                'https://github.com/reforma-ai/clowdy.git',
                'ssh://git@ssh.github.com:443/reforma-ai/clowdy.git'
            )
        ).toBe(true);
        expect(sameOriginEndpoint('https://gitlab.com/group/sub/repo.git', 'git@gitlab.com:group/sub/repo.git')).toBe(
            true
        );
        expect(sameOriginEndpoint('https://github.com/reforma-ai/clowdy.git', 'git@github.com:other/clowdy.git')).toBe(
            false
        );
        expect(sameOriginEndpoint('https://github.com/reforma-ai/clowdy.git', 'no_push')).toBe(false);
        expect(
            sameOriginEndpoint('https://github.com/reforma-ai/clowdy.git', 'http://github.com/reforma-ai/clowdy.git')
        ).toBe(false);
        expect(
            sameOriginEndpoint('https://github.com/reforma-ai/clowdy.git', 'git://github.com/reforma-ai/clowdy.git')
        ).toBe(false);
        expect(
            sameOriginEndpoint(
                'https://github.com/reforma-ai/clowdy.git',
                'ssh://git@github.com:2222/reforma-ai/clowdy.git'
            )
        ).toBe(false);
        expect(sameOriginEndpoint('alice@git.example:proj/repo.git', 'bob@git.example:proj/repo.git')).toBe(false);
        expect(sameOriginEndpoint('ssh://git@git.example/srv/repo.git', 'git@git.example:srv/repo.git')).toBe(false);
        expect(sameOriginEndpoint('ssh://git@git.example:22/a/b', 'ssh://git@git.example:2222/a/b')).toBe(false);
    });

    test('skips push when origin has multiple fetch or push URLs', async () => {
        const h = await startHarness();
        harnesses.push(h);
        const { repo, origin } = await openOriginProject(h);
        const mirror = tempDir('background-push-mirror');
        git(mirror, 'clone', '-q', '--bare', origin, '.');
        git(repo, 'switch', '-q', '-c', 'next');
        git(repo, 'push', '-q', '-u', 'origin', 'next');
        const published = git(repo, 'rev-parse', 'HEAD');
        git(mirror, 'update-ref', 'refs/heads/next', published);
        git(repo, 'remote', 'set-url', '--add', '--push', 'origin', origin);
        git(repo, 'remote', 'set-url', '--add', '--push', 'origin', mirror);
        writeFileSync(join(repo, 'README.md'), 'local edit\n');
        git(repo, 'commit', '-qam', 'Local change');

        await new WorktreeAutoUpdate(h.daemon.services).sweep();

        expect(git(origin, 'rev-parse', 'refs/heads/next')).toBe(published);
        expect(git(mirror, 'rev-parse', 'refs/heads/next')).toBe(published);

        git(repo, 'config', '--unset-all', 'remote.origin.pushurl');
        git(repo, 'remote', 'set-url', '--add', 'origin', mirror);

        await new WorktreeAutoUpdate(h.daemon.services).sweep();

        expect(git(origin, 'rev-parse', 'refs/heads/next')).toBe(published);
        expect(git(mirror, 'rev-parse', 'refs/heads/next')).toBe(published);
    });

    test('checks the remote default before pushing even when origin/HEAD is stale', async () => {
        const h = await startHarness();
        harnesses.push(h);
        const { repo, origin } = await openOriginProject(h);
        git(repo, 'switch', '-q', '-c', 'next');
        git(repo, 'push', '-q', '-u', 'origin', 'next');
        const published = git(repo, 'rev-parse', 'HEAD');
        git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/next');
        writeFileSync(join(repo, 'README.md'), 'local edit\n');
        git(repo, 'commit', '-qam', 'Local change');

        await new WorktreeAutoUpdate(h.daemon.services).sweep();

        expect(git(origin, 'rev-parse', 'refs/heads/next')).toBe(published);
    });

    test('skips conflicting worktree via merge-tree leaving clean tree and no MERGE_HEAD', async () => {
        const h = await startHarness();
        harnesses.push(h);
        const { project, folder, origin } = await openOriginProject(h);

        const workspace = await createWorktree(h, project.id, folder.id, 'wt-conflict');

        writeFileSync(join(workspace.path, 'README.md'), 'worktree edit\n');
        git(workspace.path, 'add', 'README.md');
        git(workspace.path, 'commit', '-q', '-m', 'Edit README in worktree');
        const wtBefore = git(workspace.path, 'rev-parse', 'HEAD');

        pushToOrigin(origin, 'main', { 'README.md': 'upstream edit\n' }, 'Edit README on origin');

        const updater = new WorktreeAutoUpdate(h.daemon.services);
        await updater.sweep();

        expect(git(workspace.path, 'rev-parse', 'HEAD')).toBe(wtBefore);
        expect(hasMergeHead(workspace.path)).toBe(false);
        expect(git(workspace.path, 'status', '--porcelain')).toBe('');
        expect(readFileSync(join(workspace.path, 'README.md'), 'utf8')).toBe('worktree edit\n');
    });

    test('fetches while tracked edits or staged additions block integration', async () => {
        const h = await startHarness();
        harnesses.push(h);
        const { project, folder, repo, origin } = await openOriginProject(h);

        const workspace = await createWorktree(h, project.id, folder.id, 'wt-dirty');

        const mainBefore = git(repo, 'rev-parse', 'HEAD');
        const wtBefore = git(workspace.path, 'rev-parse', 'HEAD');

        writeFileSync(join(repo, 'README.md'), 'dirty tracked edit\n');
        writeFileSync(join(workspace.path, 'staged.txt'), 'staged\n');
        git(workspace.path, 'add', 'staged.txt');

        const upstreamTip = pushToOrigin(origin, 'main', { 'upstream.txt': 'fresh\n' }, 'Upstream commit');
        const cursorBefore = h.store.headCursor();
        const startedAt = Date.now();

        const updater = new WorktreeAutoUpdate(h.daemon.services);
        await updater.sweep();

        expect(git(repo, 'rev-parse', 'HEAD')).toBe(mainBefore);
        expect(existsSync(join(repo, 'upstream.txt'))).toBe(false);
        expect(git(workspace.path, 'rev-parse', 'HEAD')).toBe(wtBefore);
        expect(existsSync(join(workspace.path, 'upstream.txt'))).toBe(false);
        expect(git(repo, 'rev-parse', 'origin/main')).toBe(upstreamTip);
        expect(await lastFetchedAt(repo)).toBeGreaterThanOrEqual(startedAt);
        expect(await lastFetchedAt(workspace.path)).toBe(await lastFetchedAt(repo));
        expect(
            h
                .events(cursorBefore)
                .filter(event => event.data.type === 'git.changed')
                .map(event => event.data)
        ).toEqual([{ type: 'git.changed', folderId: folder.id }]);
    });

    test.each([
        { kind: 'untracked', update: 'fast-forward' },
        { kind: 'ignored', update: 'fast-forward' },
        { kind: 'ignored', update: 'merge commit' },
        { kind: 'ignored nested checkout', update: 'merge commit' },
    ])('preserves a conflicting $kind file during a $update', async ({ kind, update }) => {
        const h = await startHarness();
        harnesses.push(h);
        const { repo, origin } = await openOriginProject(h);
        if (update === 'merge commit') {
            writeFileSync(join(repo, 'README.md'), 'committed local change\n');
            git(repo, 'commit', '-qam', 'Advance the local branch');
        }
        const start = git(repo, 'rev-parse', 'HEAD');
        const nested = kind === 'ignored nested checkout';
        const path = nested ? 'ignored/nested/local.txt' : 'local.txt';
        if (kind !== 'untracked') {
            writeFileSync(join(repo, '.git', 'info', 'exclude'), nested ? 'ignored/\n' : 'local.txt\n');
        }
        const localFile = join(repo, path);
        if (nested) {
            const nestedRepo = dirname(localFile);
            mkdirSync(nestedRepo, { recursive: true });
            git(nestedRepo, 'init', '-q');
        }
        writeFileSync(localFile, 'keep the local copy\n');
        const upstreamTip = pushToOrigin(origin, 'main', { [path]: 'incoming\n' }, 'Add file on origin');

        await new WorktreeAutoUpdate(h.daemon.services).sweep();

        expect(git(repo, 'rev-parse', 'origin/main')).toBe(upstreamTip);
        expect(git(repo, 'rev-parse', 'HEAD')).toBe(start);
        expect(readFileSync(localFile, 'utf8')).toBe('keep the local copy\n');
        expect(hasMergeHead(repo)).toBe(false);
    });

    test('checks both ignored directories when their names differ only by case', async () => {
        const h = await startHarness();
        harnesses.push(h);
        const { repo, origin } = await openOriginProject(h);
        writeFileSync(join(repo, 'README.md'), 'committed local change\n');
        git(repo, 'commit', '-qam', 'Advance the local branch');
        const start = git(repo, 'rev-parse', 'HEAD');
        git(repo, 'config', 'core.ignoreCase', 'true');
        writeFileSync(join(repo, '.git', 'info', 'exclude'), 'Foo/\nfoo/\n');
        mkdirSync(join(repo, 'Foo'), { recursive: true });
        mkdirSync(join(repo, 'foo'), { recursive: true });
        const localFile = join(repo, 'Foo', 'local.txt');
        writeFileSync(localFile, 'keep the local copy\n');
        writeFileSync(join(repo, 'foo', 'other.txt'), 'unrelated\n');
        const upstreamTip = pushToOrigin(origin, 'main', { 'Foo/local.txt': 'incoming\n' }, 'Add file on origin');

        await new WorktreeAutoUpdate(h.daemon.services).sweep();

        expect(git(repo, 'rev-parse', 'origin/main')).toBe(upstreamTip);
        expect(git(repo, 'rev-parse', 'HEAD')).toBe(start);
        expect(readFileSync(localFile, 'utf8')).toBe('keep the local copy\n');
    });

    test('skips checkout with an active orchestrator run', async () => {
        const gate = new GateEngine();
        const h = await startHarness({}, { engines: gateEngines(gate) });
        harnesses.push(h);
        const { project, folder, repo, origin } = await openOriginProject(h);

        const workspace = await createWorktree(h, project.id, folder.id, 'wt-busy');
        const { chat } = await h.okAsync('chat.create', {
            projectId: project.id,
            folderId: folder.id,
            workspace: { mode: 'existing', path: workspace.path },
        });
        h.ok('chat.send', { chatId: chat.id, text: 'hold worktree busy' });
        await waitFor(() => gate.isStarted('hold worktree busy'), 'busy worktree run to start');

        const wtBefore = git(workspace.path, 'rev-parse', 'HEAD');
        const upstreamTip = pushToOrigin(origin, 'main', { 'upstream.txt': 'fresh\n' }, 'Upstream commit');

        const updater = new WorktreeAutoUpdate(h.daemon.services);
        await updater.sweep();

        // Main checkout is idle so it updates; the busy worktree is skipped.
        expect(git(repo, 'rev-parse', 'HEAD')).toBe(upstreamTip);
        expect(git(workspace.path, 'rev-parse', 'HEAD')).toBe(wtBefore);

        gate.release('hold worktree busy');
        await waitFor(() => {
            const runId = getChat(h.store.db, chat.id)?.orchestratorRunId;
            return runId !== undefined && h.run(runId).status === 'succeeded';
        }, 'run to finish');
    });

    test('skips worktree whose chats are all archived but updates standalone worktrees with 0 chats', async () => {
        const h = await startHarness();
        harnesses.push(h);
        const { project, folder, origin } = await openOriginProject(h);

        // Standalone worktree (0 chats).
        const standalone = await createWorktree(h, project.id, folder.id, 'wt-standalone');

        // Worktree with a chat that gets archived.
        const archivedWt = await createWorktree(h, project.id, folder.id, 'wt-archived');
        const { chat } = await h.okAsync('chat.create', {
            projectId: project.id,
            folderId: folder.id,
            workspace: { mode: 'existing', path: archivedWt.path },
        });
        await h.okAsync('chat.setArchived', { chatId: chat.id, archived: true });

        const archivedBefore = git(archivedWt.path, 'rev-parse', 'HEAD');
        const upstreamTip = pushToOrigin(origin, 'main', { 'upstream.txt': 'fresh\n' }, 'Upstream commit');

        const updater = new WorktreeAutoUpdate(h.daemon.services);
        await updater.sweep();

        expect(git(standalone.path, 'rev-parse', 'HEAD')).toBe(upstreamTip);
        expect(git(archivedWt.path, 'rev-parse', 'HEAD')).toBe(archivedBefore);
    });

    test('respects Smart mode disabled and interval off, and live-reconfigures on POST /v1/git-smart-mode', async () => {
        const h = await startHarness({}, { worktreeAutoUpdate: { firstDelayMs: 25, intervalMs: 40 } });
        harnesses.push(h);
        const { repo, origin } = await openOriginProject(h);

        // Disable Smart mode via HTTP endpoint (triggers onGitSmartModeChanged -> reconfigure()).
        const disableRes = await h.fetch('/v1/git-smart-mode', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ enabled: false }),
        });
        expect(disableRes.status).toBe(200);

        const headBefore = git(repo, 'rev-parse', 'HEAD');
        const upstreamTip = pushToOrigin(origin, 'main', { 'smart.txt': 'enabled\n' }, 'Upstream commit');

        // Direct sweep skips when Smart mode is disabled.
        const updater = new WorktreeAutoUpdate(h.daemon.services);
        await updater.sweep();
        expect(git(repo, 'rev-parse', 'HEAD')).toBe(headBefore);

        // Re-enable Smart mode but keep interval off -> still skips.
        writeGitSmartMode(h.store.db, true);
        writeGitAutoUpdateInterval(h.store.db, 'off');
        await updater.sweep();
        expect(git(repo, 'rev-parse', 'HEAD')).toBe(headBefore);

        // Re-enable interval via POST /v1/git-smart-mode -> daemon live-reconfigures and sweeps automatically!
        const enableRes = await h.fetch('/v1/git-smart-mode', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ enabled: true, autoUpdateInterval: '15m' }),
        });
        expect(enableRes.status).toBe(200);

        await waitFor(() => git(repo, 'rev-parse', 'HEAD') === upstreamTip, 'reconfigured auto-update sweep');
        expect(readFileSync(join(repo, 'smart.txt'), 'utf8')).toBe('enabled\n');
    });

    test('keeps its timer through unchanged settings and brings both origin branches into next with an untracked file', async () => {
        const h = await startHarness();
        harnesses.push(h);
        const { repo, origin } = await openOriginProject(h);
        writeGitAutoSync(h.store.db, false);
        git(repo, 'switch', '-q', '-c', 'next');
        git(repo, 'push', '-q', '-u', 'origin', 'next');
        writeFileSync(join(repo, 'scratch.txt'), 'keep this file\n');
        const nextTip = pushToOrigin(origin, 'next', { 'from-next.txt': 'next\n' }, 'Advance next');
        const baseTip = pushToOrigin(origin, 'main', { 'from-main.txt': 'main\n' }, 'Advance main');

        const updater = new WorktreeAutoUpdate(h.daemon.services, { firstDelayMs: 80, intervalMs: 120 });
        updater.start();
        const resaves = setInterval(() => updater.reconfigure(), 8);
        try {
            await waitFor(() => {
                const commits = git(repo, 'rev-list', 'HEAD').split('\n');
                return commits.includes(nextTip) && commits.includes(baseTip);
            }, 'background update to bring in both origin tips despite unchanged settings');
            expect(git(repo, 'status', '--porcelain')).toBe('?? scratch.txt');
            expect(readFileSync(join(repo, 'scratch.txt'), 'utf8')).toBe('keep this file\n');
        } finally {
            clearInterval(resaves);
            await updater.stop();
        }
    });

    test('keeps the fetch schedule when the preceding sweep takes time', async () => {
        const h = await startHarness();
        harnesses.push(h);
        const { repo, origin } = await openOriginProject(h);
        writeFileSync(join(repo, 'README.md'), 'local edit that prevents integration\n');
        const originalHead = git(repo, 'rev-parse', 'HEAD');

        const fetchStarts: number[] = [];
        let firstFetchDone = false;
        const realNetwork = h.daemon.services.gitRemote.network;
        const runOnNetwork = realNetwork.run.bind(realNetwork);
        const delayFirstFetch = spyOn(realNetwork, 'run').mockImplementation(async (target, kind, env, run) => {
            fetchStarts.push(performance.now());
            const result = await runOnNetwork(target, kind, env, run);
            if (fetchStarts.length === 1) {
                firstFetchDone = true;
                await Bun.sleep(550);
            }
            return result;
        });
        const updater = new WorktreeAutoUpdate(h.daemon.services, { firstDelayMs: 25, intervalMs: 1000 });
        updater.start();
        try {
            await waitFor(() => firstFetchDone, 'first scheduled fetch to finish');
            const upstreamTip = pushToOrigin(origin, 'main', { 'new.txt': 'fresh\n' }, 'Advance origin');
            await waitFor(() => git(repo, 'rev-parse', 'origin/main') === upstreamTip, 'second scheduled fetch');
            expect(fetchStarts[1]! - fetchStarts[0]!).toBeLessThan(1450);
            expect(git(repo, 'rev-parse', 'HEAD')).toBe(originalHead);
        } finally {
            await updater.stop();
            delayFirstFetch.mockRestore();
        }
    });

    test('skips repositories without origin or with unreachable origin without failing other repositories', async () => {
        const h = await startHarness();
        harnesses.push(h);

        // Repo 1: no origin remote at all.
        const localOnly = makeRepo(h.config.projectsDir, 'no-origin');
        h.ok('project.add', { folders: [localOnly] });

        // Repo 2: broken origin path.
        const brokenOrigin = makeRepo(h.config.projectsDir, 'broken-origin');
        git(brokenOrigin, 'remote', 'add', 'origin', join(h.config.projectsDir, 'does-not-exist.git'));
        h.ok('project.add', { folders: [brokenOrigin] });

        // Repo 3: valid origin repo that should still update cleanly in the same sweep.
        const { repo, origin } = await openOriginProject(h, 'healthy');
        const upstreamTip = pushToOrigin(origin, 'main', { 'ok.txt': 'healthy\n' }, 'Healthy upstream');

        const updater = new WorktreeAutoUpdate(h.daemon.services);
        await updater.sweep();

        expect(git(repo, 'rev-parse', 'HEAD')).toBe(upstreamTip);
    });

    test('deduplicates updated checkout across projects sharing a folder and emits git.changed for each project', async () => {
        const h = await startHarness();
        harnesses.push(h);
        const { project: projectA, folder: folderA, repo, origin } = await openOriginProject(h, 'shared');
        const { project: projectB } = h.ok('project.add', { name: 'Second space', folders: [repo] });
        const folderB = projectB.folders[0];

        const upstreamTip = pushToOrigin(origin, 'main', { 'shared.txt': 'both\n' }, 'Shared upstream');
        const cursorBefore = h.events().at(-1)?.cursor ?? 0;

        const updater = new WorktreeAutoUpdate(h.daemon.services);
        await updater.sweep();

        expect(git(repo, 'rev-parse', 'HEAD')).toBe(upstreamTip);

        const gitEvents = h.events(cursorBefore).filter(event => event.data.type === 'git.changed');
        expect(gitEvents).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    projectId: projectA.id,
                    data: { type: 'git.changed', folderId: folderA.id },
                }),
                expect.objectContaining({
                    projectId: projectB.id,
                    data: { type: 'git.changed', folderId: folderB.id },
                }),
            ])
        );
    });

    test('skips non-owner member worktrees and owner-scopes git.changed events with workspaceId', async () => {
        const h = await startHarness();
        harnesses.push(h);
        const { project, folder, origin } = await openOriginProject(h, 'shared-machine');

        const memberA: ActorContext = {
            owner: false,
            backendId: 'backend-1',
            userId: 'user-a',
            visibleProjectIds: new Set([project.id]),
        };
        const memberB: ActorContext = {
            owner: false,
            backendId: 'backend-1',
            userId: 'user-b',
            visibleProjectIds: new Set([project.id]),
        };

        // Owner worktree.
        const ownerWt = await createWorktree(h, project.id, folder.id, 'owner-wt');

        // Member A worktree created under memberA's actor context.
        const memberCreate = await executeCommandAsync(
            h.daemon.services,
            command('workspace.create', {
                projectId: project.id,
                folderId: folder.id,
                branchName: 'member-a-wt',
            }),
            memberA
        );
        expect(memberCreate.ok).toBe(true);
        const memberPath = (memberCreate as { ok: true; data: { path: string } }).data.path;
        const memberWt = listWorkspacesOfProject(h.store.db, project.id).find(item => item.path === memberPath);
        if (!memberWt) throw new Error('Member worktree record not found');
        expect(memberWt.ownerUserId).toBe('user-a');

        const memberBefore = git(memberWt.path, 'rev-parse', 'HEAD');
        const upstreamTip = pushToOrigin(origin, 'main', { 'shared-machine.txt': 'fresh\n' }, 'Upstream commit');
        const cursorBefore = h.events().at(-1)?.cursor ?? 0;

        const updater = new WorktreeAutoUpdate(h.daemon.services);
        await updater.sweep();

        // Owner worktree updated; non-owner member worktree was skipped untouched.
        expect(git(ownerWt.path, 'rev-parse', 'HEAD')).toBe(upstreamTip);
        expect(git(memberWt.path, 'rev-parse', 'HEAD')).toBe(memberBefore);

        // Owner sees both folder-level and owner workspace git.changed events.
        const ownerEvents = h.store
            .eventsAfter(cursorBefore, project.id, 100, LOCAL_OWNER_ACTOR)
            .filter(event => event.data.type === 'git.changed');
        expect(ownerEvents.map(event => event.data)).toEqual(
            expect.arrayContaining([
                { type: 'git.changed', folderId: folder.id },
                { type: 'git.changed', folderId: folder.id, workspaceId: ownerWt.id },
            ])
        );

        // Member A sees folder-level git.changed but NOT owner's workspaceId event.
        const memberAEvents = h.store
            .eventsAfter(cursorBefore, project.id, 100, memberA)
            .filter(event => event.data.type === 'git.changed');
        expect(memberAEvents.map(event => event.data)).toEqual([{ type: 'git.changed', folderId: folder.id }]);

        // A git.changed event emitted for member A's workspace is visible only to member A, never member B or owner.
        const cursorMember = h.store.headCursor();
        h.store.tx(() =>
            h.store.emit(project.id, { type: 'git.changed', folderId: folder.id, workspaceId: memberWt.id })
        );
        expect(
            h.store
                .eventsAfter(cursorMember, project.id, 100, memberA)
                .filter(event => event.data.type === 'git.changed')
                .map(event => event.data)
        ).toEqual([{ type: 'git.changed', folderId: folder.id, workspaceId: memberWt.id }]);
        expect(
            h.store
                .eventsAfter(cursorMember, project.id, 100, memberB)
                .filter(event => event.data.type === 'git.changed')
        ).toEqual([]);
        expect(
            h.store
                .eventsAfter(cursorMember, project.id, 100, LOCAL_OWNER_ACTOR)
                .filter(event => event.data.type === 'git.changed')
        ).toEqual([]);
    });

    test('falls back to origin/<headBranch> when default branch tracks a differently named upstream branch', async () => {
        const h = await startHarness();
        harnesses.push(h);
        const { repo, origin } = await openOriginProject(h, 'mismatched-upstream');

        // Create a separate branch `release` on origin with its own commit and misconfigure `main` to track `refs/heads/release`.
        git(repo, 'branch', 'release');
        git(repo, 'push', '-q', 'origin', 'release');
        pushToOrigin(origin, 'release', { 'release-only.txt': 'from release\n' }, 'Release commit');
        const mainTip = pushToOrigin(origin, 'main', { 'main-only.txt': 'from main\n' }, 'Main commit');
        git(repo, 'config', 'branch.main.remote', 'origin');
        git(repo, 'config', 'branch.main.merge', 'refs/heads/release');

        const updater = new WorktreeAutoUpdate(h.daemon.services);
        await updater.sweep();

        expect(git(repo, 'rev-parse', 'HEAD')).toBe(mainTip);
        expect(existsSync(join(repo, 'main-only.txt'))).toBe(true);
        expect(existsSync(join(repo, 'release-only.txt'))).toBe(false);
    });

    test('creates clean merge commit when ahead > 0 even if merge.ff is set to only', async () => {
        const h = await startHarness();
        harnesses.push(h);
        const { project, folder, repo, origin } = await openOriginProject(h, 'ff-only-config');
        git(repo, 'config', 'merge.ff', 'only');

        const workspace = await createWorktree(h, project.id, folder.id, 'wt-ff-only');
        writeFileSync(join(workspace.path, 'local-only.txt'), 'local\n');
        git(workspace.path, 'add', 'local-only.txt');
        git(workspace.path, 'commit', '-q', '-m', 'Local commit');
        const localBefore = git(workspace.path, 'rev-parse', 'HEAD');

        const upstreamTip = pushToOrigin(origin, 'main', { 'upstream-only.txt': 'upstream\n' }, 'Upstream commit');

        const updater = new WorktreeAutoUpdate(h.daemon.services);
        await updater.sweep();

        const localAfter = git(workspace.path, 'rev-parse', 'HEAD');
        expect(localAfter).not.toBe(localBefore);
        expect(git(workspace.path, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ')).toEqual([
            localAfter,
            localBefore,
            upstreamTip,
        ]);
        expect(readFileSync(join(workspace.path, 'upstream-only.txt'), 'utf8')).toBe('upstream\n');
    });

    test('retries origin fetch once on concurrent ref lock race', async () => {
        const h = await startHarness();
        harnesses.push(h);
        const { repo, origin } = await openOriginProject(h, 'ref-race');

        const upstreamTip = pushToOrigin(origin, 'main', { 'raced.txt': 'after retry\n' }, 'Upstream after race');

        let calls = 0;
        const realNetwork = h.daemon.services.gitRemote.network;
        const racingNetwork: typeof realNetwork = {
            run: async (target, kind, env, run) => {
                calls++;
                if (calls === 1) {
                    return {
                        code: 1,
                        stdout: '',
                        stderr: "error: cannot lock ref 'refs/remotes/origin/main': is at 0000000 but expected 1111111\n",
                        timedOut: false,
                    } as Awaited<ReturnType<typeof run>>;
                }
                return realNetwork.run(target, kind, env, run);
            },
        };
        const servicesWithRace = {
            ...h.daemon.services,
            gitRemote: Object.assign(
                Object.create(Object.getPrototypeOf(h.daemon.services.gitRemote)),
                h.daemon.services.gitRemote,
                {
                    network: racingNetwork,
                }
            ),
        };

        const updater = new WorktreeAutoUpdate(servicesWithRace);
        await updater.sweep();

        expect(git(repo, 'rev-parse', 'HEAD')).toBe(upstreamTip);
        expect(readFileSync(join(repo, 'raced.txt'), 'utf8')).toBe('after retry\n');
    });
});
