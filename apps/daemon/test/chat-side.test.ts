import { afterAll, expect, test } from 'bun:test';

import { projectSnapshot } from '../src/domain/snapshots';
import { cleanTempDirs, startHarness } from './helpers';

afterAll(cleanTempDirs);

test('side chat identity survives updates and appears in the project snapshot', async () => {
    const h = await startHarness();
    try {
        const project = h.openRepo();
        const cursor = h.store.headCursor();
        const { chat } = h.ok('chat.create', { projectId: project.id, sideChat: true });
        expect(h.events(cursor).map(event => event.data)).toContainEqual(
            expect.objectContaining({
                type: 'chat.upserted',
                chat: expect.objectContaining({ id: chat.id, sideChat: true }),
            })
        );
        h.ok('chat.rename', { chatId: chat.id, title: 'Side conversation' });
        expect(projectSnapshot(h.store, project.id).chats).toEqual([
            expect.objectContaining({ id: chat.id, title: 'Side conversation', sideChat: true }),
        ]);
    } finally {
        await h.stop();
    }
});
