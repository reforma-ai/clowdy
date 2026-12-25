import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { WorkspaceProvisioner } from '../src/workspace-provisioning';

let temp: string;
let remote: string;
const scope = { backendId: 'backend-one', spaceId: 'space-one' };
async function git(cwd: string, ...args: string[]): Promise<string> {
    // The environment `setup.ts` cleaned: a spawn without one gets the process's first, where the daemon's git wrapper may report a commit to it.
    const child = Bun.spawn(['git', ...args], { cwd, env: process.env, stdout: 'pipe', stderr: 'pipe' });
    const output = await new Response(child.stdout).text();
    const error = await new Response(child.stderr).text();
    if (await child.exited) throw new Error(error);
    return output.trim();
}
const provisioner = (root: string, links: ConstructorParameters<typeof WorkspaceProvisioner>[1] = []) =>
    new WorkspaceProvisioner(root, links, async (cwd, url, destination) => {
        if (url === 'https://example.test/missing.git')
            throw Object.assign(new Error('Missing fixture'), { code: 'git_failed' });
        await git(cwd, 'clone', '--', remote, destination);
    });
const request = () => ({
    ...scope,
    folders: [{ id: 'folder-one', git: { url: 'https://example.test/repo.git' } }],
    workspace: { mode: 'root' as const },
});
beforeEach(async () => {
    temp = await realpath(await mkdtemp(join(tmpdir(), 'clowdy-provision-')));
    const seed = join(temp, 'seed');
    await mkdir(seed);
    await git(seed, 'init', '-b', 'main');
    await git(seed, 'config', 'user.name', 'Fixture');
    await git(seed, 'config', 'user.email', 'fixture@example.test');
    await writeFile(join(seed, 'tracked.txt'), 'committed');
    await git(seed, 'add', 'tracked.txt');
    await git(seed, 'commit', '-m', 'fixture');
    remote = join(temp, 'remote.git');
    await git(temp, 'clone', '--bare', seed, remote);
});
afterEach(async () => {
    await rm(temp, { recursive: true, force: true });
});

test('clones all repositories and reuses them after service restart on each machine', async () => {
    const input = request();
    input.folders.push({ id: 'folder-two', git: { url: 'https://example.test/repo.git' } });
    const one = provisioner(join(temp, 'machine-one'));
    const first = await one.prepare(input);
    expect(first).toHaveLength(2);
    expect(await readFile(join(first[1]!.path, 'tracked.txt'), 'utf8')).toBe('committed');
    expect(await provisioner(join(temp, 'machine-one')).prepare(input)).toEqual(first);
    const second = await provisioner(join(temp, 'machine-two')).prepare(input);
    expect(second[0]!.path).not.toBe(first[0]!.path);
    expect(await readFile(join(second[0]!.path, 'tracked.txt'), 'utf8')).toBe('committed');
});

test('reuses an explicit clone and worktree without transferring dirty files', async () => {
    const linked = join(temp, 'linked');
    await git(temp, 'clone', remote, linked);
    await writeFile(join(linked, 'tracked.txt'), 'uncommitted');
    const service = provisioner(join(temp, 'machine'), [{ ...scope, folderId: 'folder-one', rootPath: linked }]);
    expect((await service.prepare(request()))[0]).toMatchObject({ path: linked, source: 'linked', dirty: true });
    const input = {
        ...request(),
        workspace: { mode: 'worktree' as const, folderId: 'folder-one', workspaceId: 'chat-one', base: 'main' },
    };
    const first = (await service.prepare(input))[0]!;
    expect(first.dirty).toBe(false);
    expect(await readFile(join(first.path, 'tracked.txt'), 'utf8')).toBe('committed');
    await writeFile(join(first.path, 'local.txt'), 'keep');
    expect((await service.prepare(input))[0]).toMatchObject({ path: first.path, dirty: true });
    expect(await readFile(join(linked, 'tracked.txt'), 'utf8')).toBe('uncommitted');
});

test('ordinary folders require an explicit mapping scoped to the backend', async () => {
    const service = provisioner(join(temp, 'machine'), [{ ...scope, folderId: 'plain', rootPath: temp }]);
    const input = { ...scope, folders: [{ id: 'plain' }], workspace: { mode: 'root' as const } };
    expect((await service.prepare(input))[0]).toMatchObject({ path: temp, source: 'linked' });
    await expect(service.prepare({ ...input, backendId: 'other' })).rejects.toMatchObject({ code: 'unmapped' });
});

test('a failed clone can be retried without exposing raw Git errors', async () => {
    const service = provisioner(join(temp, 'machine'));
    const input = request();
    input.folders[0]!.git.url = 'https://example.test/missing.git';
    await expect(service.prepare(input)).rejects.toMatchObject({ code: 'git_failed' });
    expect((await service.prepare(request()))[0]!.source).toBe('managed');
});

test('a machine without Git reports the missing executable', async () => {
    const path = process.env.PATH;
    process.env.PATH = temp;
    try {
        await expect(new WorkspaceProvisioner(join(temp, 'machine')).prepare(request())).rejects.toMatchObject({
            code: 'git_failed',
            message: 'Install Git on this machine and try again',
        });
    } finally {
        process.env.PATH = path;
    }
});

test.skipIf(process.platform === 'win32').each([
    {
        failure: 'missing credentials',
        stderr: "fatal: could not read Username for 'https://example.test': terminal prompts disabled",
        guidance:
            'Git authentication failed on this machine. Configure Git credentials for the account running Clowdy and try again.',
    },
    {
        failure: 'an unverified SSH host',
        stderr: 'Host key verification failed.',
        guidance:
            'SSH could not verify the Git server on this machine. Verify its host key for the account running Clowdy and try again.',
    },
])('a noninteractive clone explains $failure', async ({ stderr, guidance }) => {
    await writeFile(
        join(temp, 'git'),
        `#!/bin/sh
cat >&2 <<'ERROR'
${stderr}
ERROR
exit 128
`,
        { mode: 0o755 }
    );
    const path = process.env.PATH;
    process.env.PATH = `${temp}:${path}`;
    try {
        await expect(new WorkspaceProvisioner(join(temp, 'machine')).prepare(request())).rejects.toMatchObject({
            code: 'git_failed',
            message: guidance,
        });
    } finally {
        process.env.PATH = path;
    }
});

test('concurrent service instances cannot race a clone and retry reuses the winner', async () => {
    const root = join(temp, 'machine');
    const results = await Promise.allSettled([
        provisioner(root).prepare(request()),
        provisioner(root).prepare(request()),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const failed = results.find(result => result.status === 'rejected') as PromiseRejectedResult;
    expect(failed.reason).toMatchObject({ code: 'busy' });
    expect(await provisioner(root).prepare(request())).toHaveLength(1);
});

test('changed repository identity never replaces the managed checkout', async () => {
    const service = provisioner(join(temp, 'machine'));
    const first = (await service.prepare(request()))[0]!;
    const input = request();
    input.folders[0]!.git.url = 'https://example.test/different.git';
    await expect(service.prepare(input)).rejects.toMatchObject({ code: 'conflict' });
    expect(await readFile(join(first.path, 'tracked.txt'), 'utf8')).toBe('committed');
});

test('new worktrees use available remote commits without changing the existing root', async () => {
    const service = provisioner(join(temp, 'machine'));
    const first = (await service.prepare(request()))[0]!;
    const seed = join(temp, 'seed');
    await writeFile(join(seed, 'tracked.txt'), 'new commit');
    await git(seed, 'commit', '-am', 'update');
    await git(seed, 'push', remote, 'main');
    await git(first.path, 'fetch', 'origin');
    await git(first.path, 'branch', 'updated', 'origin/main');
    const result = (
        await service.prepare({
            ...request(),
            workspace: {
                mode: 'worktree',
                folderId: 'folder-one',
                workspaceId: 'new-chat',
                base: 'updated',
            },
        })
    )[0]!;
    expect(await readFile(join(result.path, 'tracked.txt'), 'utf8')).toBe('new commit');
    expect(await readFile(join(first.path, 'tracked.txt'), 'utf8')).toBe('committed');
});

test('malformed requests fail before provisioning any folder', async () => {
    const service = provisioner(join(temp, 'machine'));
    await expect(service.prepare({ ...request(), workspace: { mode: 'other' } } as never)).rejects.toMatchObject({
        code: 'invalid',
    });
    await expect(service.prepare({ ...request(), folders: [null] } as never)).rejects.toMatchObject({
        code: 'invalid',
    });
});

test('a managed checkout replaced by a symlink is refused without touching its target', async () => {
    const service = provisioner(join(temp, 'machine'));
    const first = (await service.prepare(request()))[0]!;
    await rm(first.path, { recursive: true });
    await symlink(join(temp, 'seed'), first.path, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(service.prepare(request())).rejects.toMatchObject({ code: 'conflict' });
    expect(await readFile(join(temp, 'seed', 'tracked.txt'), 'utf8')).toBe('committed');
});

test.skipIf(process.platform === 'win32')(
    'clone uses StrictHostKeyChecking=accept-new when GIT_SSH_COMMAND is unset',
    async () => {
        const log = join(temp, 'git-env.log');
        await writeFile(
            join(temp, 'git'),
            `#!/bin/sh
printf '%s\\n' "$GIT_SSH_COMMAND" > ${JSON.stringify(log)}
exit 128
`,
            { mode: 0o755 }
        );
        const path = process.env.PATH;
        const previousSsh = process.env.GIT_SSH_COMMAND;
        process.env.PATH = `${temp}:${path}`;
        delete process.env.GIT_SSH_COMMAND;
        try {
            await expect(new WorkspaceProvisioner(join(temp, 'machine')).prepare(request())).rejects.toMatchObject({
                code: 'git_failed',
            });
            expect(await readFile(log, 'utf8')).toContain('StrictHostKeyChecking=accept-new');
        } finally {
            process.env.PATH = path;
            if (previousSsh !== undefined) process.env.GIT_SSH_COMMAND = previousSsh;
        }
    }
);
