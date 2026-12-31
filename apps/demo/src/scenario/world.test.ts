import { describe, expect, it } from 'vitest';

import { projectsOf } from '../runtime/boot';
import { DemoTransport } from '../runtime/DemoTransport';
import { createWorld } from './world';

import type { CommandInput } from '@clowdy/app/daemon/transport';

const world = createWorld();
const devices = [world.computer, ...Object.values(world.devices)];

describe('the scenario', () => {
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
});
