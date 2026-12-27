// @vitest-environment happy-dom
import { FileSystemError } from '@clowdy/file-manager/provider';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    createFixtureData,
    FIXTURE_PROJECT_ID,
    FIXTURE_WORKSPACE_CHAT_ID,
    withFixtureWorkspace,
} from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore } from '../../stores';
import { filesManagerOf } from '../files/openInFiles';
import { filesStoreOf } from '../files/useFilesStore';
import { chatPlace, type Place } from '../sidePanel/currentPlace';
import { addServer } from './addServer';

import type { FixtureServersOptions } from '../../daemon/fixtureServers';
import type { ServerContext } from './serverActions';

let transport: FixtureTransport;
let root: RootStore;
let folder: Place;
let worktree: Place;

async function setup(servers?: FixtureServersOptions) {
    transport = new FixtureTransport({ data: withFixtureWorkspace(createFixtureData()), servers });
    root = new RootStore(transport);
    await root.load();
    root.selectProject(FIXTURE_PROJECT_ID);

    const { folders } = root.selectedProject!.project;

    folder = { folder: folders[0] };
    worktree = chatPlace(folders, root.selectedProject!.chats.get(FIXTURE_WORKSPACE_CHAT_ID)!);
}

const context = (place: Place): ServerContext => ({ root, projectId: FIXTURE_PROJECT_ID, place });
const files = (place: Place) => transport.fileSystem(FIXTURE_PROJECT_ID, place.folder.id, place.workspace?.id);
const text = async (place: Place, path: string) => {
    const content = await files(place).read(path);

    return content.kind === 'text' ? content.text : undefined;
};
const exists = (place: Place, path: string) =>
    files(place)
        .read(path)
        .then(
            () => true,
            () => false
        );
const activeTab = async (place: Place) => (await filesManagerOf(root, FIXTURE_PROJECT_ID, place)).tabs.active?.path;

beforeEach(async () => {
    localStorage.clear();
});

afterEach(() => {
    filesStoreOf(root).dispose();
    root.dispose();
    vi.restoreAllMocks();
    localStorage.clear();
});

describe('Add server', () => {
    it('opens the launch file the project already has in the Files tab, and writes nothing', async () => {
        await setup();

        const before = await text(folder, '.clowdy/launch.json');

        expect(await addServer(context(folder))).toEqual({ ok: true, file: '.clowdy/launch.json', created: false });

        expect(await text(folder, '.clowdy/launch.json')).toBe(before);
        expect(await activeTab(folder)).toBe('.clowdy/launch.json');
        expect({
            open: root.ui.forProject(FIXTURE_PROJECT_ID).sidePanelOpen,
            tab: root.ui.forProject(FIXTURE_PROJECT_ID).sidePanelTab,
        }).toEqual({
            open: true,
            tab: 'files',
        });
    });

    it('opens .claude/launch.json when that is the only launch file there, and makes no .clowdy one beside it', async () => {
        await setup({ none: true });
        await files(folder).write('.claude/launch.json', '// the Claude Desktop file\n{ "configurations": [] }\n');

        expect(await addServer(context(folder))).toEqual({ ok: true, file: '.claude/launch.json', created: false });

        expect(await activeTab(folder)).toBe('.claude/launch.json');
        expect(await exists(folder, '.clowdy/launch.json')).toBe(false);
    });

    it('opens .clowdy/launch.json when both files are there', async () => {
        await setup();
        await files(folder).write('.claude/launch.json', '{ "configurations": [] }\n');

        expect(await addServer(context(folder))).toMatchObject({ file: '.clowdy/launch.json', created: false });
    });

    it('makes .clowdy/launch.json with one dev example, formatted with four spaces, when there is no launch file, and opens it', async () => {
        await setup({ none: true });

        expect(await addServer(context(folder))).toEqual({ ok: true, file: '.clowdy/launch.json', created: true });

        const made = (await text(folder, '.clowdy/launch.json'))!;

        expect(JSON.parse(made)).toEqual({
            version: '0.0.1',
            configurations: [{ name: 'dev', runtimeExecutable: 'npm', runtimeArgs: ['run', 'dev'], port: 3000 }],
        });
        expect(made.split('\n').slice(0, 3)).toEqual(['{', '    "version": "0.0.1",', '    "configurations": [']);
        expect(await activeTab(folder)).toBe('.clowdy/launch.json');
    });

    it('makes the file in the worktree the chat works in, and leaves the folder’s checkout without one', async () => {
        await setup({ none: true });

        expect(await addServer(context(worktree))).toMatchObject({ file: '.clowdy/launch.json', created: true });

        expect([await exists(worktree, '.clowdy/launch.json'), await exists(folder, '.clowdy/launch.json')]).toEqual([
            true,
            false,
        ]);
    });

    it('copies the effective launch file into the worktree for manual editing', async () => {
        await setup({ none: true });
        const path = '.claude/launch.json';
        const original =
            '// Keep the checkout shortcut\n{ "configurations": [{"name":"Docs","url":"https://example.test/"}]}\n';
        await files(folder).write(path, original);

        expect(await addServer(context(worktree), undefined, 'edit')).toEqual({ ok: true, file: path, created: true });
        expect(await text(worktree, path)).toBe(original);
        expect(await activeTab(worktree)).toBe(path);
        expect(await exists(worktree, '.clowdy/launch.json')).toBe(false);
    });

    it('never replaces a file that appeared between the look and the write, and opens that one', async () => {
        await setup({ none: true });

        const own =
            '// my own servers\n{ "configurations": [ { "name": "mine", "program": "serve.js", "port": 4000 } ] }\n';
        const provider = files(folder);

        await provider.write('.clowdy/launch.json', own);

        // The look at both files finds nothing, as it would just before another window made one.
        vi.spyOn(provider, 'read')
            .mockRejectedValueOnce(new FileSystemError('NotFound', 'Not found'))
            .mockRejectedValueOnce(new FileSystemError('NotFound', 'Not found'));

        expect(await addServer(context(folder))).toEqual({ ok: true, file: '.clowdy/launch.json', created: false });
        expect(await text(folder, '.clowdy/launch.json')).toBe(own);
    });

    it('does not write over a file it could not read, whatever the reason', async () => {
        await setup({ none: true });

        const own = '{ "configurations": [] }\n';
        const provider = files(folder);

        await provider.write('.clowdy/launch.json', own);
        vi.spyOn(provider, 'read').mockImplementation(() =>
            Promise.reject(new FileSystemError('NoPermission', 'No permission'))
        );

        expect(await addServer(context(folder))).toMatchObject({ ok: false });
        expect(await activeTab(folder)).toBeUndefined();

        vi.restoreAllMocks();

        expect(await text(folder, '.clowdy/launch.json')).toBe(own);
    });

    it('touches no file for a worktree that is not made yet', async () => {
        await setup({ none: true });

        const system = vi.spyOn(transport, 'fileSystem');
        const unmade = { folder: worktree.folder, workspace: { ...worktree.workspace!, ready: false } };

        expect(await addServer(context(unmade))).toMatchObject({ ok: false });
        expect(system).not.toHaveBeenCalled();
    });
});
