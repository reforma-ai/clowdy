import { afterAll, expect, test } from 'bun:test';

import { projectSnapshot, rootSnapshot } from '../src/domain/snapshots';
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
        expect(rootSnapshot(h.store).activity?.chats.find(item => item.id === chat.id)?.sideChat).toBe(true);
        h.ok('chat.rename', { chatId: chat.id, title: 'Side conversation' });
        expect(projectSnapshot(h.store, project.id).chats).toEqual([
            expect.objectContaining({ id: chat.id, title: 'Side conversation', sideChat: true }),
        ]);
        const { chat: main } = h.ok('chat.create', { projectId: project.id });
        expect(rootSnapshot(h.store).activity?.chats.find(item => item.id === main.id)).not.toHaveProperty('sideChat');
    } finally {
        await h.stop();
    }
});
