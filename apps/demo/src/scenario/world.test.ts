import { afterEach, describe, expect, it, vi } from 'vitest';

import { bootDemo, projectsOf } from '../runtime/boot';
import { DemoTransport } from '../runtime/DemoTransport';
import { demoBackends } from '../runtime/demoBackends';
import { playDemo } from './live';
import { createWorld } from './world';

import type { CommandInput } from '@clowdy/app/daemon/transport';
import type { Demo } from '../runtime/boot';

const world = createWorld();
const devices = [world.computer, ...Object.values(world.devices)];

describe('the scenario', () => {
    it('gives new chats of different devices different ids', async () => {
        const world = createWorld();
        const { computer, devices } = await bootDemo(world);
        const ids = await Promise.all(
            [computer, ...Object.values(devices)].map(async daemon => {
                const [{ id: projectId } = { id: '' }] = daemon.device.data.projects;
                const made = await daemon.command({ type: 'chat.create', projectId } as CommandInput);

                return (made as { data?: { chatId?: string; chat?: { id: string } } }).data;
            })
        );

        expect(new Set(ids.map(data => JSON.stringify(data))).size).toBe(ids.length);
        expect(ids).not.toContain(undefined);
    });

    it('opens the first chat in its own Space alone', async () => {
        const world = createWorld();
        const { root } = await bootDemo(world);
        const opened = world.computer.data.projects.map(({ id }) => [id, root.ui.forProject(id).chatId]);

        expect(opened.filter(([, chatId]) => chatId !== null)).toEqual([[world.start.projectId, world.start.chatId]]);
    });

    it('gives every chat a stream and an agent that its device has', () => {
        for (const { data } of devices)
            for (const chat of data.chats) {
                expect(data.items[chat.orchestratorRunId!]?.length, chat.title).toBeGreaterThan(0);
                expect(
                    data.agents.map(({ id }) => id),
                    chat.title
                ).toContain(chat.engine);

                const models = data.agentModels[chat.engine!]?.models.map(({ id }) => id);

                expect(models, chat.title).toContain(chat.model);
            }
    });

    it('uses an id once over all devices', () => {
        const ids = devices.flatMap(({ data }) => [...data.chats, ...data.runs].map(({ id }) => id));

        expect(new Set(ids).size).toBe(ids.length);
    });

    it('links the task board to chats and tasks that are there', () => {
        const chats = projectsOf(world);

        for (const board of Object.values(world.cloud.boards))
            for (const [chat, keys] of Object.entries(board.chatTasks)) {
                expect(chats.has(chat), chat).toBe(true);
                for (const key of keys) expect(board.tasks.map(task => task.key)).toContain(key);
            }
    });

    it('names nobody’s real address', () => {
        // The page is public, and all of its people are made up.
        const addresses = JSON.stringify(world).match(/[\w.]+@[\w-]+(\.[a-z]+)+/g) ?? [];

        expect(addresses.filter(address => !/\.example$|^git@(github|gitlab)\.com$/.test(address))).toEqual([]);
    });
});

describe('DemoTransport', () => {
    const { projectId } = world.start;
    const transport = new DemoTransport(createWorld().computer, { isLocal: true });
    const place = { folderId: 'fld_orbit', workspaceId: 'wks_views' };

    it('starts a new chat in any worktree of the scenario', async () => {
        for (const device of [createWorld().computer, ...Object.values(createWorld().devices)]) {
            const daemon = new DemoTransport(device, { isLocal: false });

            for (const { projectId, workspace } of device.data.chats) {
                if (!workspace) continue;

                const { folderId, path, id } = workspace;

                expect(
                    await daemon.command({ type: 'workspace.open', projectId, folderId, path } as CommandInput),
                    path
                ).toMatchObject({ ok: true, data: { workspace: { id } } });
            }
        }
    });

    it('commits the chosen files of a worktree', async () => {
        const before = await transport.getGitStatus(projectId, place);
        const { sha } = await transport.commitGit(projectId, place, ['src/views/ViewStore.ts'], 'fix: put it back');
        const after = await transport.getGitStatus(projectId, place);

        expect(before).toMatchObject({ entries: { length: 2 }, base: { ahead: 2 } });
        expect(after).toMatchObject({ head: { commit: sha }, entries: { length: 1 }, base: { ahead: 3 } });
    });

    it('shows a worktree with its own files over those of the folder', async () => {
        const files = transport.fileSystem(projectId, 'fld_orbit', 'wks_views');

        expect(await files.read('src/views/types.ts')).toMatchObject({ text: expect.stringContaining('SavedView') });
        expect(await files.read('README.md')).toMatchObject({ text: expect.stringContaining('# Orbit') });
    });

    it('sends the script’s events after the snapshot’s cursor', async () => {
        const { cursor } = await transport.getProjectSnapshot(projectId);
        const seen: number[] = [];

        transport.subscribe(
            cursor,
            event => seen.push(event.cursor),
            () => undefined
        );
        transport.updateRun('run-cht_launch', { summary: 'Changed' });
        await Promise.resolve();

        expect(seen).toEqual([cursor + 1]);
    });

    it('puts a discarded file back in the files as well', async () => {
        const device = createWorld().computer;
        const daemon = new DemoTransport(device, { isLocal: true });
        const files = daemon.fileSystem(projectId, 'fld_orbit');
        const changes = device.repositories[0]!.checkout.uncommitted;
        const edited = changes.find(({ before }) => before !== null)!;
        const added = changes.find(({ before }) => before === null)!;

        await daemon.discardGit(projectId, { folderId: 'fld_orbit' }, [edited.path, added.path]);

        expect(await files.read(edited.path)).toMatchObject({ text: edited.before });
        await expect(files.read(added.path)).rejects.toThrow();
    });

    describe('with a clock', () => {
        afterEach(() => vi.useRealTimers());

        it('ends a rerun of the failed checks with the same result', async () => {
            vi.useFakeTimers();

            const world = createWorld();
            const device = Object.values(world.devices).find(({ ci }) => ci.some(run => run.state === 'failed'))!;
            const daemon = new DemoTransport(device, { isLocal: false });
            const { id, projectId, chatId, url } = device.ci.find(run => run.state === 'failed')!;
            const stateOf = async () => [
                (await daemon.getChatCi(projectId, chatId)).runs.find(run => run.id === id)?.state,
                (await daemon.getPullRequestCi(projectId, url)).ci?.state,
            ];

            await daemon.rerunChatCi(projectId, chatId, id);
            expect(await stateOf()).toEqual(['running', 'running']);

            await vi.advanceTimersByTimeAsync(15_000);
            expect(await stateOf()).toEqual(['failed', 'failed']);
        });

        it('keeps the script out of the turn that the visitor starts after a stop', async () => {
            vi.useFakeTimers();

            const daemon = new DemoTransport(createWorld().computer, { isLocal: true });
            const runId = 'run-cht_launch';

            playDemo({ computer: daemon, devices: {} } as unknown as Demo);
            await vi.advanceTimersByTimeAsync(12_500);
            await daemon.command({ type: 'run.cancel', runId } as CommandInput);
            await vi.advanceTimersByTimeAsync(100);
            await daemon.command({ type: 'chat.send', chatId: 'cht_launch', text: 'Hello' } as CommandInput);
            await vi.advanceTimersByTimeAsync(60_000);

            const written = JSON.stringify(daemon.device.data.items[runId]);

            expect(written).toContain('Hello');
            expect(written).toContain('This is a demo');
            expect(written).not.toContain('All 48 tests pass');
        });
    });
});

describe('the task board', () => {
    const { cloud } = createWorld();
    const [spaceId, { tasks, labels }] = Object.entries(cloud.boards).find(([, board]) =>
        board.tasks.some(({ parentId }) => parentId !== null)
    )!;
    const bridge = demoBackends(cloud);
    const request = async <T>(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown) => {
        const reply = await bridge.request<T>({
            connectionId: cloud.connection.id,
            method,
            path: `/v1/spaces/${spaceId}${path}`,
            body,
        } as Parameters<typeof bridge.request>[0]);

        expect(reply.ok, `${method} ${path}`).toBe(true);

        return (reply as { body: T }).body;
    };
    const listed = async () => (await request<{ tasks: Array<{ id: string }> }>('GET', '/tasks')).tasks.map(t => t.id);

    it('adds the first task of an empty board', async () => {
        const cloud = createWorld().cloud;
        const [spaceId] = Object.entries(cloud.boards).find(([, { tasks }]) => tasks.length === 0)!;
        const reply = await demoBackends(cloud).request({
            connectionId: cloud.connection.id,
            method: 'POST',
            path: `/v1/spaces/${spaceId}/tasks`,
            body: { title: 'First' },
        } as Parameters<typeof bridge.request>[0]);

        expect(reply).toMatchObject({ ok: true, body: { title: 'First', key: 'REF-1', spaceId, archivedAt: null } });
    });

    it('archives a task with those inside it, and takes them back', async () => {
        const child = tasks.find(({ parentId }) => parentId !== null)!;
        const family = [child.parentId!, child.id];

        await request('POST', `/tasks/${child.parentId}/archive`, {});
        expect(await listed()).not.toEqual(expect.arrayContaining([expect.stringMatching(family.join('|'))]));

        await request('POST', `/tasks/${child.parentId}/unarchive`, {});
        expect(await listed()).toEqual(expect.arrayContaining(family));
    });

    it('edits and deletes comments, labels and tasks', async () => {
        const task = tasks.at(-1)!;
        const comment = await request<{ id: string }>('POST', `/tasks/${task.id}/comments`, { body: 'One' });
        const label = await request<{ id: string }>('POST', '/labels', { name: 'Later' });

        expect(await request('PATCH', `/tasks/${task.id}/comments/${comment.id}`, { body: 'Two' })).toMatchObject({
            body: 'Two',
        });
        expect(await request('PATCH', `/labels/${label.id}`, { name: 'Soon' })).toMatchObject({ name: 'Soon' });
        await request('DELETE', `/tasks/${task.id}/comments/${comment.id}`);
        await request('DELETE', `/labels/${label.id}`);
        expect(labels.map(({ id }) => id)).not.toContain(label.id);

        await request('DELETE', `/tasks/${task.id}`);
        expect(await listed()).not.toContain(task.id);
    });
});
