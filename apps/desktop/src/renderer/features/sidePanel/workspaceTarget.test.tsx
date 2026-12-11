// @vitest-environment happy-dom

import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { ChatWorkspaceProvider, ChatWorkspaceScope, purgeRemoteFileDrafts, useChatWorkspace } from './workspaceTarget';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function scope(machineId: string) {
    const transport = new FixtureTransport();
    const project = (await transport.getRootSnapshot()).projects.find(project => project.id === FIXTURE_PROJECT_ID)!;
    return new ChatWorkspaceScope({
        connectionId: 'connection',
        backendId: 'backend',
        accountId: 'account',
        spaceId: 'space',
        chatId: 'chat',
        machineId,
        authorization: 'full-workspace',
        projectId: project.id,
        place: { folder: project.folders[0] },
        transport,
    });
}

it('isolates identical worker IDs and disposes remote file watches and terminal views without touching another machine', async () => {
    const first = await scope('first');
    const second = await scope('second');
    const a = await first.files.startedManagerOf(first.target.projectId, first.target.place);
    const b = await second.files.startedManagerOf(second.target.projectId, second.target.place);
    expect(a).not.toBe(b);
    expect(a.canCopy).toBeFalsy();
    const terminalA = await first.terminals.ensureOne(first.target.projectId, first.target.place.folder.id);
    const terminalB = await second.terminals.ensureOne(second.target.projectId, second.target.place.folder.id);
    expect(terminalA).not.toBe(terminalB);
    const dispose = vi.fn();
    terminalA!.view = { dispose };
    first.dispose();
    expect(dispose).toHaveBeenCalledOnce();
    expect(first.terminals.sessions).toEqual([]);
    expect(second.terminals.sessions).toContain(terminalB);
    expect(() => first.target.transport.fileSystem(first.target.projectId, first.target.place.folder.id)).toThrow();
    expect(await first.terminals.ensureOne(first.target.projectId, first.target.place.folder.id)).toBeUndefined();
    second.dispose();
});

it('keeps one scope through equivalent target renders and StrictMode effect replay', async () => {
    const seed = await scope('first');
    const target = { ...seed.target, transport: new FixtureTransport() };
    const container = document.createElement('div');
    const root = createRoot(container);
    let current: ChatWorkspaceScope | null | undefined;
    function Read() {
        current = useChatWorkspace();
        return null;
    }
    const draw = (value: typeof target) =>
        act(async () =>
            root.render(
                <StrictMode>
                    <ChatWorkspaceProvider target={value}>
                        <Read />
                    </ChatWorkspaceProvider>
                </StrictMode>
            )
        );
    await draw(target);
    const first = current!;
    await first.files.startedManagerOf(target.projectId, target.place);
    await draw({ ...target });
    expect(current).toBe(first);
    expect(() => first.target.transport.fileSystem(target.projectId, target.place.folder.id)).not.toThrow();
    await act(async () => root.unmount());
    expect(() => first.target.transport.fileSystem(target.projectId, target.place.folder.id)).toThrow();
    seed.dispose();
});

it('retains only dirty remote drafts across reconnection and purges the authenticated account', async () => {
    const first = await scope('draft-machine');
    const target = first.target;
    const manager = await first.files.startedManagerOf(target.projectId, target.place);
    const provider = target.transport.fileSystem(target.projectId, target.place.folder.id);
    await provider.write('draft.txt', 'base\n');
    const document = await manager.open('draft.txt');
    document!.replaceText('keep me\n');
    first.dispose();
    const fresh = await scope('draft-machine');
    const freshProvider = fresh.target.transport.fileSystem(target.projectId, target.place.folder.id);
    await freshProvider.write('draft.txt', 'changed disk\n');
    const restored = await fresh.files.startedManagerOf(target.projectId, target.place);
    const draft = restored.tabs.get('draft.txt')!;
    expect(draft.state?.doc.toString()).toBe('keep me\n');
    expect(draft.conflict).toBe(true);
    expect(await draft.save()).toBe(false);
    const other = await scope('different-machine');
    const isolated = await other.files.startedManagerOf(target.projectId, target.place);
    expect(isolated.tabs.get('draft.txt')).toBeUndefined();
    purgeRemoteFileDrafts({
        connectionId: target.connectionId,
        backendId: target.backendId,
        accountId: target.accountId,
    });
    expect(() => fresh.target.transport.fileSystem(target.projectId, target.place.folder.id)).toThrow();
    const afterPurge = await scope('draft-machine');
    const empty = await afterPurge.files.startedManagerOf(target.projectId, target.place);
    expect(empty.tabs.get('draft.txt')).toBeUndefined();
    afterPurge.dispose();
    other.dispose();
});

it('serializes overlapping scopes of the same place before restoring their drafts', async () => {
    const first = await scope('overlap-machine');
    const { projectId, place } = first.target;
    const original = await first.files.startedManagerOf(projectId, place);
    await first.target.transport.fileSystem(projectId, place.folder.id).write('first.txt', 'base');
    (await original.open('first.txt'))!.replaceText('first edit');

    // A replacement arrives before the old provider has retired. Its constructor must retire the old scope first.
    const second = await scope('overlap-machine');
    expect(first.isAvailable()).toBe(false);
    const replacement = await second.files.startedManagerOf(projectId, place);
    expect(replacement.tabs.get('first.txt')?.state?.doc.toString()).toBe('first edit');
    replacement.tabs.get('first.txt')!.replaceText('continued edit');
    await second.target.transport.fileSystem(projectId, place.folder.id).write('second.txt', 'base');
    (await replacement.open('second.txt'))!.replaceText('second edit');
    first.dispose(); // Late cleanup must not replace the newer editor's drafts.
    second.dispose();

    const third = await scope('overlap-machine');
    const restored = await third.files.startedManagerOf(projectId, place);
    expect(restored.tabs.get('first.txt')?.state?.doc.toString()).toBe('continued edit');
    expect(restored.tabs.get('second.txt')?.state?.doc.toString()).toBe('second edit');
    purgeRemoteFileDrafts({
        connectionId: third.target.connectionId,
        backendId: third.target.backendId,
        accountId: third.target.accountId,
        machineId: third.target.machineId,
    });
    first.dispose();
    second.dispose();
    const afterPurge = await scope('overlap-machine');
    expect((await afterPurge.files.startedManagerOf(projectId, place)).tabs.documents).toEqual([]);
    afterPurge.dispose();
});

it('retains a draft when its path temporarily becomes a directory', async () => {
    const first = await scope('directory-draft');
    const { projectId, place } = first.target;
    const original = await first.files.startedManagerOf(projectId, place);
    await first.target.transport.fileSystem(projectId, place.folder.id).write('draft.txt', 'base');
    (await original.open('draft.txt'))!.replaceText('unsaved edit');
    first.dispose();
    const directory = await scope('directory-draft');
    await directory.target.transport.fileSystem(projectId, place.folder.id).createDirectory('draft.txt');
    const blocked = await directory.files.startedManagerOf(projectId, place);
    expect(blocked.tabs.get('draft.txt')).toBeUndefined();
    directory.dispose();
    const fresh = await scope('directory-draft');
    await fresh.target.transport.fileSystem(projectId, place.folder.id).write('draft.txt', 'base');
    const restored = await fresh.files.startedManagerOf(projectId, place);
    expect(restored.tabs.get('draft.txt')?.state?.doc.toString()).toBe('unsaved edit');
    purgeRemoteFileDrafts({
        connectionId: fresh.target.connectionId,
        backendId: fresh.target.backendId,
        accountId: fresh.target.accountId,
        machineId: fresh.target.machineId,
    });
});

it('restores drafts when place display metadata changes', async () => {
    const first = await scope('metadata-machine');
    const target = first.target;
    const manager = await first.files.startedManagerOf(target.projectId, target.place);
    await target.transport.fileSystem(target.projectId, target.place.folder.id).write('draft.txt', 'base');
    (await manager.open('draft.txt'))!.replaceText('edited');
    first.dispose();
    const fresh = new ChatWorkspaceScope({
        ...target,
        transport: new FixtureTransport(),
        place: { folder: { ...target.place.folder, settings: { name: 'Renamed folder' } } },
    });
    const restored = await fresh.files.startedManagerOf(target.projectId, fresh.target.place);
    expect(restored.tabs.get('draft.txt')?.state?.doc.toString()).toBe('edited');
    purgeRemoteFileDrafts({
        connectionId: target.connectionId,
        backendId: target.backendId,
        accountId: target.accountId,
        place: target.place,
    });
    expect(fresh.isAvailable()).toBe(false);
});

it('keeps local and unavailable provider states distinct', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    let value: ReturnType<typeof useChatWorkspace>;
    function Read() {
        value = useChatWorkspace();
        return null;
    }
    await act(async () =>
        root.render(
            <ChatWorkspaceProvider target={undefined}>
                <Read />
            </ChatWorkspaceProvider>
        )
    );
    expect(value).toBeUndefined();
    await act(async () =>
        root.render(
            <ChatWorkspaceProvider target={null}>
                <Read />
            </ChatWorkspaceProvider>
        )
    );
    expect(value).toBeNull();
    await act(async () =>
        root.render(
            <ChatWorkspaceProvider target={undefined}>
                <Read />
            </ChatWorkspaceProvider>
        )
    );
    expect(value).toBeUndefined();
    await act(async () => root.unmount());
});
