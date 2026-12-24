import { afterAll, expect, test } from 'bun:test';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { getChat } from '../src/db/chats';
import { cachedGitRead, gitRead, withGitReadSignal } from '../src/domain/git';
import { TtlCache } from '../src/lib/cache';
import {
    cleanTempDirs,
    latch,
    makeRepo,
    REAL_GIT,
    ScriptEngine,
    scriptEngines,
    startHarness,
    tempDir,
    waitFor,
} from './helpers';

afterAll(cleanTempDirs);

test('request cancellation kills a nested git child after an await', async () => {
    const dir = tempDir('git-request-abort');
    const pidPath = join(dir, 'pid');
    const executable = join(dir, 'git');
    writeFileSync(executable, `#!/bin/sh\necho $$ > '${pidPath}'\nwhile :; do :; done\n`);
    chmodSync(executable, 0o755);
    const controller = new AbortController();
    const pending = withGitReadSignal(controller.signal, async () => {
        await Promise.resolve();
        return gitRead(dir, ['status'], { env: { PATH: dir }, timeoutMs: 15000 });
    });
    await waitFor(() => existsSync(pidPath), 'git child starts');
    const pid = Number(readFileSync(pidPath, 'utf8'));
    controller.abort();
    expect(await pending).toEqual({ ok: false, reason: 'unavailable' });
    await waitFor(() => {
        try {
            process.kill(pid, 0);
            return false;
        } catch {
            return true;
        }
    }, 'git child exits');
});

test('concurrent request cache callers share a load and one cancellation leaves the other alive', async () => {
    const cache = new TtlCache<number>();
    const gate = latch();
    const controller = new AbortController();
    let loads = 0;
    const load = async () => {
        loads++;
        await gate.wait();
        return { value: 1, keepMs: 10000 };
    };
    const first = withGitReadSignal(controller.signal, () => cachedGitRead(cache, 'same', load));
    const second = withGitReadSignal(new AbortController().signal, () => cachedGitRead(cache, 'same', load));
    await Promise.resolve();
    controller.abort();
    await expect(first).rejects.toThrow();
    gate.release();
    expect(await second).toBe(1);
    expect(loads).toBe(1);
    expect(cache.peek('same')).toBe(1);
});

test('the shared load aborts when all callers leave and cannot cache its late answer', async () => {
    const cache = new TtlCache<number>();
    const gate = latch();
    const firstController = new AbortController();
    const secondController = new AbortController();
    let sharedSignal: AbortSignal | undefined;
    let loads = 0;
    const load = async (signal: AbortSignal) => {
        sharedSignal = signal;
        loads++;
        await gate.wait();
        return { value: 1, keepMs: 10000 };
    };
    const first = cache.getIsolated('same', load, firstController.signal);
    const second = cache.getIsolated('same', load, secondController.signal);
    await Promise.resolve();
    firstController.abort();
    await expect(first).rejects.toThrow();
    expect(sharedSignal?.aborted).toBe(false);
    secondController.abort();
    await expect(second).rejects.toThrow();
    expect(sharedSignal?.aborted).toBe(true);
    gate.release();
    await Bun.sleep(0);
    expect(loads).toBe(1);
    expect(cache.peek('same')).toBeUndefined();
});

for (const invalidation of ['clear', 'delete'] as const) {
    test(`request cache does not resurrect a load after ${invalidation}`, async () => {
        const cache = new TtlCache<number>();
        const gate = latch();
        const pending = withGitReadSignal(new AbortController().signal, () =>
            cachedGitRead(cache, 'same', async () => {
                await gate.wait();
                return { value: 1, keepMs: 10000 };
            })
        );
        if (invalidation === 'clear') cache.clear();
        else cache.delete('same');
        cache.set('same', 2, 10000);
        gate.release();
        expect(await pending).toBe(1);
        expect(cache.peek('same')).toBe(2);
    });
}

test.each([
    [
        'git/status',
        (projectId: string, folderId: string) => `/v1/projects/${projectId}/git/status?folderId=${folderId}`,
        'status',
    ],
    [
        'git/changes',
        (projectId: string, folderId: string) => `/v1/projects/${projectId}/git/changes?folderId=${folderId}&scope=all`,
        'diff',
    ],
    [
        'git/history',
        (projectId: string, folderId: string) => `/v1/projects/${projectId}/git/history?folderId=${folderId}`,
        'log',
    ],
    [
        'git/file',
        (projectId: string, folderId: string) =>
            `/v1/projects/${projectId}/git/file?folderId=${folderId}&scope=uncommitted&path=README.md`,
        'diff',
    ],
    [
        'git/branches',
        (projectId: string, folderId: string) => `/v1/projects/${projectId}/git/branches?folderId=${folderId}`,
        'for-each-ref',
    ],
    [
        'git/viewed',
        (projectId: string, folderId: string) =>
            `/v1/projects/${projectId}/git/viewed?folderId=${folderId}&scope=branch`,
        '--verify',
    ],
    [
        'projects/:id/files',
        (projectId: string, _folderId: string) => `/v1/projects/${projectId}/files?query=README`,
        'ls-files',
    ],
] as const)('aborting %s route kills its git child process immediately', async (_label, buildPath, stallSubcommand) => {
    const repo = makeRepo(tempDir('git-route-abort'));
    const h = await startHarness();
    const originalPath = process.env.PATH ?? '';
    try {
        const { project } = h.ok('project.add', { name: 'AbortRepo', folders: [repo] });
        const folderId = project.folders[0]!.id;

        // Create a git wrapper that stalls only on the target expensive subcommand so earlier rev-parse checks succeed.
        const binDir = tempDir('git-route-abort-bin');
        const pidPath = join(binDir, 'pid');
        const wrapper = join(binDir, 'git');
        writeFileSync(
            wrapper,
            `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "${stallSubcommand}" ]; then
    echo $$ > '${pidPath}'
    while :; do sleep 1; done
  fi
done
exec '${REAL_GIT}' "$@"
`
        );
        chmodSync(wrapper, 0o755);
        process.env.PATH = `${binDir}:${originalPath}`;

        const controller = new AbortController();
        const pending = h.fetch(buildPath(project.id, folderId), { signal: controller.signal });
        await waitFor(() => existsSync(pidPath), `${stallSubcommand} child starts`);
        const pid = Number(readFileSync(pidPath, 'utf8'));
        controller.abort();
        await pending.catch(() => undefined);
        await waitFor(() => {
            try {
                process.kill(pid, 0);
                return false;
            } catch {
                return true;
            }
        }, `${stallSubcommand} child exits after abort`);
    } finally {
        process.env.PATH = originalPath;
        await h.stop();
    }
});

test('aborting POST /v1/projects/:id/fs/search kills its ripgrep child process immediately', async () => {
    const dir = tempDir('fs-search-abort');
    writeFileSync(join(dir, 'hello.txt'), 'needle\n');
    const binDir = tempDir('fs-search-abort-bin');
    const pidPath = join(binDir, 'rg-pid');
    const fakeRg = join(binDir, 'rg');
    writeFileSync(fakeRg, `#!/bin/sh\necho $$ > '${pidPath}'\nwhile :; do sleep 1; done\n`);
    chmodSync(fakeRg, 0o755);

    const h = await startHarness();
    try {
        const { project } = h.ok('project.add', { name: 'SearchAbort', folders: [dir] });
        const folderId = project.folders[0]!.id;
        // Point ContentSearch's locator at our stalling fake ripgrep binary.
        (h.daemon.services.fs.contentSearch as unknown as { locator: { find(): string } }).locator = {
            find: () => fakeRg,
        };

        const controller = new AbortController();
        const pending = h.fetch(`/v1/projects/${project.id}/fs/search`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ folderId, query: 'needle' }),
            signal: controller.signal,
        });
        await waitFor(() => existsSync(pidPath), 'ripgrep child starts');
        const pid = Number(readFileSync(pidPath, 'utf8'));
        controller.abort();
        await pending.catch(() => undefined);
        await waitFor(() => {
            try {
                process.kill(pid, 0);
                return false;
            } catch {
                return true;
            }
        }, 'ripgrep child exits after abort');
    } finally {
        await h.stop();
    }
});

test('aborting chat workspace and task detail routes kills their git child processes immediately', async () => {
    const repo = makeRepo(tempDir('git-detail-abort'));
    const engine = new ScriptEngine(async function* ({ number }) {
        yield { type: 'session', sessionId: `s${number}` };
        yield { type: 'text', delta: 'Done', done: false };
        yield { type: 'text', delta: '', done: true, messageId: `m${number}` };
        yield { type: 'done', result: 'Done' };
    });
    const h = await startHarness({}, { engines: scriptEngines(engine) });
    const originalPath = process.env.PATH ?? '';
    try {
        const { project } = h.ok('project.add', { name: 'DetailAbortRepo', folders: [repo] });
        const { chat } = await h.okAsync('chat.create', {
            projectId: project.id,
            title: 'Worktree chat',
            workspace: { mode: 'new' },
        });
        h.ok('chat.send', { chatId: chat.id, text: 'Prepare worktree' });
        await waitFor(() => {
            const updated = getChat(h.store.db, chat.id);
            const run = updated?.orchestratorRunId ? h.run(updated.orchestratorRunId) : undefined;
            return run?.status === 'succeeded';
        }, 'worktree turn succeeds');

        const { task } = h.ok('task.create', {
            projectId: project.id,
            title: 'Task with location',
        });
        h.ok('task.location.add', { taskId: task.id, chatId: chat.id, path: repo });

        const routes = [
            `/v1/chats/${chat.id}/workspace`,
            `/v1/tasks/${task.id}/detail`,
            `/v1/projects/${project.id}/tasks/${encodeURIComponent(task.key)}/detail`,
        ];

        for (const [index, routePath] of routes.entries()) {
            const binDir = tempDir(`git-detail-abort-bin-${index}`);
            const pidPath = join(binDir, 'pid');
            const wrapper = join(binDir, 'git');
            writeFileSync(
                wrapper,
                `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "worktree" ]; then
    echo $$ > '${pidPath}'
    while :; do sleep 1; done
  fi
done
exec '${REAL_GIT}' "$@"
`
            );
            chmodSync(wrapper, 0o755);
            process.env.PATH = `${binDir}:${originalPath}`;

            const controller = new AbortController();
            const pending = h.fetch(routePath, { signal: controller.signal });
            await waitFor(() => existsSync(pidPath), `worktree git child starts for ${routePath}`);
            const pid = Number(readFileSync(pidPath, 'utf8'));
            controller.abort();
            await pending.catch(() => undefined);
            await waitFor(() => {
                try {
                    process.kill(pid, 0);
                    return false;
                } catch {
                    return true;
                }
            }, `worktree git child exits after abort for ${routePath}`);
        }
    } finally {
        process.env.PATH = originalPath;
        await h.stop();
    }
});
