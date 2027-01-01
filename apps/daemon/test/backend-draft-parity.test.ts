import { afterAll, afterEach, expect, test } from 'bun:test';
import { rebindNewChatDraftKey } from '@clowdy/protocol';

import { HttpTransport } from '../../../packages/app/src/daemon/httpTransport';
import { WorkspaceConnection } from '../../desktop/src/main/backends/workspaceConnection';
import { cleanup, closeFixtures, fixture } from './backend-workspace-fixture';
import { openFolder } from './fs-helpers';
import { cleanTempDirs } from './helpers';

import type { Command, SyncedComposerDoc } from '@clowdy/protocol';

afterAll(cleanTempDirs);
afterEach(closeFixtures);

type Mode = 'native' | 'ssh' | 'relay';

function desktopTransport(address: { url: string; token: string }, isLocal: boolean) {
    const transport = new HttpTransport({ ...address, isLocal });
    cleanup.push(() => transport.close());
    return transport;
}

async function draftWorkspace(mode: Mode) {
    const f = await fixture();
    const { project, folderId } = openFolder(f.h, { 'fixture.txt': 'content' });
    const draftUuid = crypto.randomUUID();
    const draftKey = `@new-chat:${project.id}:${draftUuid}`;
    const native = { url: f.h.url, token: f.h.config.token };
    if (mode === 'native')
        return { project, folderId, draftKey, draftUuid, open: () => desktopTransport(native, true) };

    const adapter = new WorkspaceConnection({
        selection: {
            connectionId: 'draft-parity',
            backendId: f.backendId,
            userId: f.user.id,
            machineId: f.machine.id,
        },
        resolve: async () => ({ url: f.url, token: f.client.token }),
        ...(mode === 'ssh' && { resolveDirect: () => native }),
    });
    cleanup.push(() => adapter.stop());
    await adapter.start();
    expect(adapter.status).toBe('connected');
    return { project, folderId, draftKey, draftUuid, open: () => desktopTransport(adapter.address!, false) };
}

test.each(['native', 'ssh', 'relay'] as const)(
    'sends a saved plain text draft through %s once across retries',
    async mode => {
        const { project, folderId, draftKey, draftUuid, open } = await draftWorkspace(mode);
        const text = 'Send the saved draft';
        const doc: SyncedComposerDoc = {
            type: 'doc',
            content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
        };
        let transport = open();
        await transport.upsertNewChatDraft(project.id, draftUuid, {
            folderId,
            workspace: null,
            doc,
            files: [],
            attachments: [],
        });
        transport.close();
        transport = open();
        expect((await transport.getProjectSnapshot(project.id)).newChatDrafts).toMatchObject([{ doc }]);

        const wireKey = rebindNewChatDraftKey(`@new-chat:sidebar:${draftUuid}`, 'sidebar', project.id)!;
        expect(wireKey).toBe(draftKey);
        expect(await transport.getAnnotationDraftState(project.id, wireKey)).toEqual({ revision: 0, annotations: [] });

        const create: Command = {
            type: 'chat.create',
            requestId: crypto.randomUUID(),
            projectId: project.id,
            folderId,
            engine: 'fake',
            annotationDraft: { draftId: wireKey, screenshotIds: [] },
        };
        const first = await transport.command(create);
        if (!first.ok) throw new Error(first.error.message);
        transport.close();
        transport = open();
        expect(await transport.command(create)).toEqual(first);
        const { chat } = first.data as { chat: { id: string } };
        // Creating a chat from a synced draft removes it immediately and blocks re-upserting the bound UUID.
        expect((await transport.getProjectSnapshot(project.id)).newChatDrafts).toEqual([]);
        await expect(
            transport.upsertNewChatDraft(project.id, draftUuid, {
                folderId,
                workspace: null,
                doc,
                files: [],
                attachments: [],
            })
        ).rejects.toMatchObject({ status: 409 });
        expect((await transport.getProjectSnapshot(project.id)).newChatDrafts).toEqual([]);
        expect(await transport.getAnnotationDraft(project.id, wireKey)).toEqual({ state: 'bound', chatId: chat.id });
        expect(await transport.getAnnotationDraftState(project.id, wireKey)).toEqual({
            revision: 0,
            annotations: [],
            boundChatId: chat.id,
        });
        expect(await transport.getAnnotationDraftState(project.id, chat.id)).toEqual({ revision: 0, annotations: [] });

        const send: Command = {
            type: 'chat.send',
            chatId: chat.id,
            requestId: crypto.randomUUID(),
            text,
            annotationRevision: 0,
        };
        const accepted = await transport.command(send);
        expect(accepted.ok).toBe(true);
        transport.close();
        transport = open();
        expect(await transport.command(send)).toEqual(accepted);
        await transport.deleteNewChatDraft(project.id, draftUuid);
        expect(await transport.getProjectSnapshot(project.id)).toMatchObject({
            chats: [{ id: chat.id }],
            runs: [expect.objectContaining({ chatId: chat.id })],
            newChatDrafts: [],
        });
    }
);

test('a remote draft with a canceled capture can be discarded without allowing a late capture', async () => {
    const { project, draftKey, open } = await draftWorkspace('relay');
    const transport = open();
    const pin = crypto.randomUUID();
    const acquire = () => transport.acquireAnnotationCapture(project.id, draftKey, pin);
    const discard = () => transport.deleteAnnotationDraft(project.id, draftKey);
    const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aN0AAAAASUVORK5CYII=',
        'base64'
    );

    await acquire();
    const image = await transport.uploadAnnotationImage(
        project.id,
        draftKey,
        pin,
        new File([png], 'capture.png', { type: 'image/png' })
    );
    const download = () => transport.getAnnotationImage(project.id, draftKey, image.id);
    expect(Buffer.from(await (await download()).arrayBuffer())).toEqual(png);
    await expect(discard()).rejects.toMatchObject({ status: 409 });
    await transport.releaseAnnotationCapture(project.id, draftKey, pin, true);
    await discard();
    expect(await transport.getAnnotationDraft(project.id, draftKey)).toEqual({ state: 'discarded' });
    await expect(download()).rejects.toMatchObject({ status: 404 });
    await expect(acquire()).rejects.toMatchObject({ status: 404 });
});
