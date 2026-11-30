// @vitest-environment happy-dom
import { plainTextToDoc } from '@clowdy/components/RichInput';
import { beforeEach, describe, expect, it, vi } from 'vitest';

describe('chat draft persistence', () => {
    beforeEach(() => {
        localStorage.clear();
        vi.resetModules();
    });

    it('restores independent rich documents after a reload and forgets a cleared draft', async () => {
        const first = await import('./composerDrafts');
        const rich = {
            type: 'doc',
            content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hello', marks: [{ type: 'bold' }] }] }],
        };
        first.saveDraft('chat-one', rich);
        first.saveDraft('chat-two', plainTextToDoc('Other'));
        first.saveDraft(first.editDraftKey('chat-one', 'item'), plainTextToDoc('Temporary'));
        vi.resetModules();
        const reloaded = await import('./composerDrafts');
        expect([reloaded.draftOf('chat-one'), reloaded.messageOf(reloaded.draftOf('chat-two'))]).toEqual([
            rich,
            'Other',
        ]);
        expect(reloaded.messageOf(reloaded.draftOf(first.editDraftKey('chat-one', 'item')))).toBe('');
        reloaded.dropDraft('chat-one');
        vi.resetModules();
        const afterClear = await import('./composerDrafts');
        expect(afterClear.messageOf(afterClear.draftOf('chat-one'))).toBe('');
    });

    it('recovers uploaded files and reports interrupted uploads after a reload', async () => {
        const files = await import('./composerFiles');
        const ready = { id: 'att-1', name: 'image.png', mediaType: 'image/png', size: 3 };
        files.setFiles('chat-files', [
            { key: 'one', ...ready, status: 'ready', attachment: ready, preview: 'blob:old' },
            { key: 'two', name: 'pending.txt', mediaType: 'text/plain', size: 4, status: 'uploading' },
        ]);
        vi.resetModules();
        const reloaded = await import('./composerFiles');
        expect(reloaded.filesOf('chat-files')).toEqual([
            { key: 'one', name: 'image.png', mediaType: 'image/png', size: 3, status: 'ready', attachment: ready },
            {
                key: 'two',
                name: 'pending.txt',
                mediaType: 'text/plain',
                size: 4,
                status: 'error',
                error: 'Upload interrupted; remove and attach the file again',
            },
        ]);
        reloaded.setFiles('chat-files', []);
        vi.resetModules();
        expect((await import('./composerFiles')).filesOf('chat-files')).toEqual([]);
    });

    it('retains a reply card across reload and forgets it when removed', async () => {
        const quotes = await import('./composerQuotes');
        const reply = { role: 'assistant' as const, text: 'Earlier answer' };
        quotes.setReplyQuote('chat-reply', reply);
        vi.resetModules();
        const reloaded = await import('./composerQuotes');
        expect(reloaded.replyQuoteOf('chat-reply')).toEqual(reply);
        reloaded.dropReplyQuote('chat-reply');
        vi.resetModules();
        expect((await import('./composerQuotes')).replyQuoteOf('chat-reply')).toBeUndefined();
    });

    it('recovers the exact pending request and newer editable content after a reload', async () => {
        const { transitionExisting } = await import('./existingChatJournal');
        const { saveDraft } = await import('./composerDrafts');
        const { setFiles } = await import('./composerFiles');
        const file = { id: 'attachment-1', name: 'a.txt', mediaType: 'text/plain', size: 1 };
        const pending = {
            command: {
                type: 'chat.send' as const,
                requestId: 'request-1',
                chatId: 'chat-pending',
                text: 'first',
                attachmentIds: ['attachment-1'],
                editorContext: { path: '/work/docs/plan.md', dirty: false },
            },
            doc: plainTextToDoc('first'),
            files: [
                {
                    key: 'first',
                    name: file.name,
                    mediaType: file.mediaType,
                    size: file.size,
                    status: 'ready' as const,
                    attachment: file,
                },
            ],
        };
        expect(transitionExisting('chat-pending', { doc: plainTextToDoc(''), files: [], pending })).toBe(true);
        saveDraft('chat-pending', plainTextToDoc('later'));
        const later = { id: 'attachment-2', name: 'b.txt', mediaType: 'text/plain', size: 2 };
        setFiles('chat-pending', [{ key: 'later', ...later, status: 'ready', attachment: later }]);
        vi.resetModules();
        const journal = await import('./existingChatJournal');
        const drafts = await import('./composerDrafts');
        const files = await import('./composerFiles');
        expect(journal.existingState('chat-pending').pending).toEqual(pending);
        expect(drafts.messageOf(drafts.draftOf('chat-pending'))).toBe('later');
        expect(files.filesOf('chat-pending').map(item => item.attachment?.id)).toEqual(['attachment-2']);
    });

    it('retains an attachment-only new chat until its files are removed', async () => {
        const { NewChatDrafts } = await import('../../stores/NewChatDrafts');
        const drafts = new NewChatDrafts('project');
        const id = drafts.createOrOpen(null, null).id;
        drafts.updateHasFiles(id, true);
        expect(new NewChatDrafts('project').get(id)?.hasFiles).toBe(true);
        drafts.updateHasFiles(id, false);
        expect(new NewChatDrafts('project').get(id)).toBeUndefined();
    });

    it('reports storage failures instead of claiming the draft was saved', async () => {
        const { toast } = await import('@clowdy/components/Toast');
        const { saveDraftStorage } = await import('./draftStorage');
        const warning = vi.spyOn(toast, 'error').mockImplementation(() => 'warning');
        const storage = {
            getItem: () => 'old',
            setItem: () => {
                throw new Error('quota');
            },
        };
        expect(saveDraftStorage(storage, 'draft', { text: 'new' })).toBe(false);
        expect(warning).toHaveBeenCalledOnce();
        warning.mockRestore();
    });

    it('keeps a cleared draft empty in memory if saving its removal fails', async () => {
        const drafts = await import('./composerDrafts');
        drafts.saveDraft('failed-clear', plainTextToDoc('Previous'));
        const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
            throw new Error('quota');
        });
        drafts.dropDraft('failed-clear');
        expect(drafts.messageOf(drafts.draftOf('failed-clear'))).toBe('');
        storage.mockRestore();
    });
});
