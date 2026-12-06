// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { TransportError } from '../../daemon/transport';
import { NewChatDrafts } from '../../stores/NewChatDrafts';
import { beginAnnotationCapture, setAnnotationDraft } from './composerAnnotations';
import { discardAnnotationDraft } from './discardAnnotationDraft';

const stub = (remove: (projectId: string, draftId: string) => Promise<void>) => ({
    deleteAnnotationDraft: remove,
    getAnnotationDraft: vi.fn(),
    getProjectSnapshot: vi.fn(),
});

describe('discarding a new chat draft', () => {
    beforeEach(() => localStorage.clear());

    it('keeps the journal locked after an uncertain response and retries the same tombstone', async () => {
        const drafts = new NewChatDrafts('project');
        const id = drafts.createOrOpen(null, null).id;
        const key = `@new-chat:project:${id}`;
        const remove = vi.fn().mockRejectedValueOnce(new Error('network')).mockResolvedValueOnce(undefined);
        expect(await discardAnnotationDraft(drafts, stub(remove), 'project', id, key)).toBe(false);
        const reloaded = new NewChatDrafts('project');
        expect(reloaded.get(id)?.deleting).toBe(true);
        expect(setAnnotationDraft(key, { annotations: [], annotationEdit: { text: 'late' } })).toBe(false);
        expect(await discardAnnotationDraft(reloaded, stub(remove), 'project', id, key)).toBe(true);
        expect(reloaded.get(id)).toBeUndefined();
        expect(remove.mock.calls).toEqual([
            ['project', key],
            ['project', key],
        ]);
        expect(setAnnotationDraft(key, { annotations: [], annotationEdit: { text: 'later' } })).toBe(false);
    });

    it('does not discard a draft that has started creating a chat', async () => {
        const drafts = new NewChatDrafts('project');
        const id = drafts.createOrOpen(null, null).id;
        drafts.updateOperation(id, { type: 'chat.create', requestId: 'request', projectId: 'project' });
        const remove = vi.fn();
        expect(await discardAnnotationDraft(drafts, stub(remove), 'project', id, `@new-chat:project:${id}`)).toBe(
            false
        );
        expect(remove).not.toHaveBeenCalled();
        expect(drafts.get(id)?.operation?.type).toBe('chat.create');
    });

    it('does not discard a comment that arrived after the close control appeared', async () => {
        const drafts = new NewChatDrafts('project');
        const id = drafts.createOrOpen(null, null).id;
        const key = `@new-chat:project:${id}`;
        expect(setAnnotationDraft(key, { annotations: [], annotationEdit: { text: 'new comment' } })).toBe(true);
        const remove = vi.fn();
        expect(await discardAnnotationDraft(drafts, stub(remove), 'project', id, key)).toBe(false);
        expect(remove).not.toHaveBeenCalled();
        expect(drafts.get(id)?.annotationEdit?.text).toBe('new comment');
    });

    it('keeps a draft while a registered capture is in progress', async () => {
        const drafts = new NewChatDrafts('project');
        const id = drafts.createOrOpen(null, null).id;
        const key = `@new-chat:project:${id}`;
        const remove = vi.fn();
        expect(beginAnnotationCapture(key, 'capture-1')).toBe(true);
        expect(await discardAnnotationDraft(drafts, stub(remove), 'project', id, key)).toBe(false);
        expect(remove).not.toHaveBeenCalled();
        expect(new NewChatDrafts('project').get(id)?.annotationCaptures).toEqual(['capture-1']);
    });

    it('keeps a bound draft separate from changes in the existing chat', async () => {
        const drafts = new NewChatDrafts('project');
        const id = drafts.createOrOpen(null, null).id;
        const key = `@new-chat:project:${id}`;
        const remove = vi.fn().mockRejectedValue(new TransportError('Draft is bound', 409));
        const transport = {
            ...stub(remove),
            getAnnotationDraft: vi.fn().mockResolvedValue({ state: 'bound', chatId: 'chat-1' }),
            getProjectSnapshot: vi.fn().mockResolvedValue({ chats: [{ id: 'chat-1' }] }),
        };
        setAnnotationDraft('chat-1', { annotations: [], annotationEdit: { text: 'existing edit' } });
        expect(await discardAnnotationDraft(drafts, transport, 'project', id, key)).toBe(false);
        expect(drafts.get(id)).toMatchObject({ boundChatId: 'chat-1', deleting: undefined });
        expect(setAnnotationDraft(key, { annotations: [], annotationEdit: { text: 'late capture' } })).toBe(true);
        const reloaded = new NewChatDrafts('project');
        expect(reloaded.get(id)).toMatchObject({ boundChatId: 'chat-1', annotationEdit: { text: 'late capture' } });
        expect((await import('./composerAnnotations')).annotationDraftOf('chat-1').annotationEdit).toEqual({
            text: 'existing edit',
        });
    });

    it('retains the source draft when the bound chat has been deleted', async () => {
        const drafts = new NewChatDrafts('project');
        const id = drafts.createOrOpen(null, null).id;
        const key = `@new-chat:project:${id}`;
        const transport = {
            ...stub(vi.fn().mockRejectedValue(new TransportError('Bound', 409))),
            getAnnotationDraft: vi.fn().mockResolvedValue({ state: 'bound', chatId: 'deleted-chat' }),
            getProjectSnapshot: vi.fn().mockResolvedValue({ chats: [] }),
        };
        expect(await discardAnnotationDraft(drafts, transport, 'project', id, key)).toBe(false);
        expect(drafts.get(id)).toMatchObject({ boundChatId: 'deleted-chat', boundChatMissing: true });
    });

    it('keeps deletion pending when binding lookup cannot be completed', async () => {
        const drafts = new NewChatDrafts('project');
        const id = drafts.createOrOpen(null, null).id;
        const key = `@new-chat:project:${id}`;
        const transport = {
            ...stub(vi.fn().mockRejectedValue(new TransportError('Bound', 409))),
            getAnnotationDraft: vi.fn().mockRejectedValue(new Error('offline')),
        };
        expect(await discardAnnotationDraft(drafts, transport, 'project', id, key)).toBe(false);
        expect(drafts.get(id)?.deleting).toBe(true);
    });

    it('keeps an unbound draft when another window holds a capture', async () => {
        const drafts = new NewChatDrafts('project');
        const id = drafts.createOrOpen(null, null).id;
        const key = `@new-chat:project:${id}`;
        const transport = {
            ...stub(vi.fn().mockRejectedValue(new TransportError('Capture active', 409))),
            getAnnotationDraft: vi.fn().mockResolvedValue({ state: 'unbound' }),
        };
        expect(await discardAnnotationDraft(drafts, transport, 'project', id, key)).toBe(false);
        expect(drafts.get(id)?.deleting).toBeUndefined();
        expect(setAnnotationDraft(key, { annotations: [], annotationEdit: { text: 'still here' } })).toBe(true);
    });
});
