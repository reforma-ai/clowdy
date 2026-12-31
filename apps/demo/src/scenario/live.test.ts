import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DemoTransport } from '../runtime/DemoTransport';
import { SERVER } from './cloud';
import { playDemo } from './live';
import { filesFor } from './visitor';
import { createWorld } from './world';

import type { CommandInput } from '@clowdy/app/daemon/transport';
import type { Chat } from '@clowdy/protocol';
import type { Demo } from '../runtime/boot';

const DARK = { folderId: 'fld_orbit', workspaceId: 'wks_dark' };
const NOTE = 'docs/request.md';

function play() {
    const world = createWorld();
    const computer = new DemoTransport(world.computer, { isLocal: true });
    const server = new DemoTransport(world.devices[SERVER]!, { isLocal: false, firstId: 10_000 });

    playDemo({ computer, devices: { [SERVER]: server } } as unknown as Demo);

    return { computer, server };
}

const said = (transport: DemoTransport, runId: string) => JSON.stringify(transport.device.data.items[runId]);
const send = (transport: DemoTransport, chatId: string, text: string) =>
    transport.command({ type: 'chat.send', chatId, text } as CommandInput);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('the backend of the demo', () => {
    it('brings every story to its end by itself', async () => {
        const { computer, server } = play();

        expect(await computer.getGitStatus('prj_orbit', DARK)).toMatchObject({ entries: [], base: { ahead: 0 } });

        await vi.advanceTimersByTimeAsync(15_000);
        expect(await computer.getGitStatus('prj_orbit', DARK)).toMatchObject({
            entries: [{ path: 'styles/tokens.css' }],
        });

        await vi.advanceTimersByTimeAsync(165_000);
        expect(await computer.getGitStatus('prj_orbit', DARK)).toMatchObject({ entries: [], base: { ahead: 1 } });
        expect((await computer.getChatPullRequests('prj_orbit', 'cht_sso')).items[0]?.pr).toMatchObject({
            state: 'merged',
        });
        expect((await computer.getChatCi('prj_tidepool', 'cht_release')).runs[0]).toMatchObject({ state: 'passed' });

        for (const [transport, chat] of [
            [computer, 'cht_launch'],
            [computer, 'cht_dark'],
            [computer, 'cht_sso'],
            [computer, 'cht_release'],
            [server, 'cht_load'],
        ] as const)
            expect(transport.run(`run-${chat}`), chat).toMatchObject({ status: 'succeeded' });
    });

    it('writes the message of a visitor into the working tree, ready to commit', async () => {
        const { computer } = play();
        const place = { folderId: 'fld_orbit', workspaceId: 'wks_views' };
        const paths = async () => {
            const status = await computer.getGitStatus('prj_orbit', place);

            return status.isRepository ? status.entries.map(({ path }) => path) : [];
        };

        await send(computer, 'cht_views', 'Sort the saved views by name');
        await vi.advanceTimersByTimeAsync(40_000);

        expect(await paths()).toContain(NOTE);
        expect(await computer.fileSystem('prj_orbit', 'fld_orbit', 'wks_views').read(NOTE)).toMatchObject({
            text: '# Your request\n\n> Sort the saved views by name\n',
        });
        expect(computer.run('run-cht_views')).toMatchObject({ status: 'succeeded' });
        expect(said(computer, 'run-cht_views')).toContain('no model read your message');

        const committed = computer.commitGit('prj_orbit', place, [NOTE], 'docs: add a request');

        await vi.advanceTimersByTimeAsync(1000);
        await committed;
        expect(await paths()).not.toContain(NOTE);
    });

    it('writes nothing after the visitor stops the turn', async () => {
        const { computer } = play();

        await send(computer, 'cht_views', 'Sort the saved views by name');
        await vi.advanceTimersByTimeAsync(1000);
        await computer.command({ type: 'run.cancel', runId: 'run-cht_views' } as CommandInput);
        await vi.advanceTimersByTimeAsync(40_000);

        expect(said(computer, 'run-cht_views')).not.toContain(NOTE);
        expect(computer.run('run-cht_views')).toMatchObject({ status: 'cancelled' });
    });

    it('keeps the changes of a worktree that the visitor made', async () => {
        const { computer } = play();
        const made = (await computer.command({
            type: 'chat.create',
            projectId: 'prj_orbit',
            folderId: 'fld_orbit',
            workspace: { mode: 'new' },
        } as CommandInput)) as { data: { chat: Chat } };
        const { id, workspace } = made.data.chat;

        await send(computer, id, 'Add an export');
        await vi.advanceTimersByTimeAsync(40_000);

        expect(
            await computer.getGitStatus('prj_orbit', { folderId: 'fld_orbit', workspaceId: workspace!.id })
        ).toMatchObject({ entries: [{ path: NOTE }] });
        // The folder it came from has none of it.
        expect(JSON.stringify(await computer.getGitStatus('prj_orbit', { folderId: 'fld_orbit' }))).not.toContain(NOTE);
    });

    it('answers where there is no code', async () => {
        const { computer } = play();

        await send(computer, 'cht_lisbon', 'And if it rains?');
        await vi.advanceTimersByTimeAsync(20_000);

        expect(said(computer, 'run-cht_lisbon')).toContain('no model read your message');
        expect(computer.run('run-cht_lisbon')).toMatchObject({ status: 'succeeded' });
    });
});

it('looks for the words of a message in the code', () => {
    const files = { 'src/a.ts': 'invoice', 'src/b.ts': 'nothing', 'README.md': 'invoice' };

    expect(filesFor('Send the invoice again', files)).toEqual({ word: 'invoice', paths: ['src/a.ts'] });
    expect(filesFor('Привет', files)).toEqual({ paths: ['src/a.ts', 'src/b.ts'] });
});
