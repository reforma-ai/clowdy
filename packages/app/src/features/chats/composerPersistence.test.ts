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

    it('keeps comments and an unfinished edit in separate new chat drafts after reopening', async () => {
        const { NewChatDrafts } = await import('../../stores/NewChatDrafts');
        const { setAnnotationDraft } = await import('./composerAnnotations');
        const drafts = new NewChatDrafts('project');
        const one = drafts.createOrOpen(null, null).id;
        const two = drafts.forTask('task', plainTextToDoc(''), null).id;
        const document = { kind: 'opaque' as const, generation: '12345678-1234-4123-8123-123456789abc' };
        const annotation = {
            version: 1 as const,
            id: 'note',
            owner: { projectId: 'project', draftId: `@new-chat:project:${one}` },
            comment: 'Change this',
            page: { url: 'https://example.com', document, frame: document },
            viewport: { width: 800, height: 600 },
            target: { kind: 'regions' as const, rects: [{ x: 1, y: 2, width: 3, height: 4 }] },
            screenshotId: 'image',
        };
        expect(
            setAnnotationDraft(`@new-chat:project:${one}`, {
                annotations: [annotation],
                annotationEdit: { text: 'unfinished' },
            })
        ).toBe(true);
        expect(
            setAnnotationDraft(`@new-chat:project:${two}`, { annotations: [], annotationEdit: { text: 'other' } })
        ).toBe(true);
        const reloaded = new NewChatDrafts('project');
        expect([
            reloaded.get(one)?.annotations,
            reloaded.get(one)?.annotationEdit,
            reloaded.get(two)?.annotationEdit,
        ]).toEqual([[annotation], { text: 'unfinished' }, { text: 'other' }]);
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

    it.each(['chat', 'question:chat:round:'])('preserves the note when restoring cannot write %s', async blockedKey => {
        const { toast } = await import('@clowdy/components/Toast');
        const { draftOf, restoreQuestionDraft, saveDraft } = await import('./composerDrafts');
        const storageModule = await import('../../stores/storage');
        const question = 'question:chat:round:';
        const note = plainTextToDoc('An unsent note');
        saveDraft(question, note);
        const warning = vi.spyOn(toast, 'error').mockImplementation(() => 'warning');
        const storage = vi.spyOn(storageModule, 'browserStorage').mockReturnValue({
            getItem: key => localStorage.getItem(key),
            setItem: (key, value) => {
                if (key === `clowdy:existing-composer:${blockedKey}`) throw new Error('Storage write failed');
                localStorage.setItem(key, value);
            },
        });
        try {
            expect(restoreQuestionDraft(question, 'chat')).toBe(false);
            expect(draftOf(question)).toEqual(note);
        } finally {
            storage.mockRestore();
            warning.mockRestore();
        }
        vi.resetModules();
        const reloaded = await import('./composerDrafts');
        expect([reloaded.draftOf(question), reloaded.messageOf(reloaded.draftOf('chat'))]).toEqual([note, '']);
    });

    it('keeps the saved comment draft when a later write fails', async () => {
        const { annotationDraftOf, setAnnotationDraft } = await import('./composerAnnotations');
        expect(setAnnotationDraft('chat-comments', { annotations: [], annotationEdit: { text: 'saved' } })).toBe(true);
        const storageModule = await import('../../stores/storage');
        const storage = vi.spyOn(storageModule, 'browserStorage').mockReturnValue({
            getItem: () => null,
            setItem: () => {
                throw new Error('quota');
            },
        });
        expect(setAnnotationDraft('chat-comments', { annotations: [], annotationEdit: { text: 'lost' } })).toBe(false);
        expect(annotationDraftOf('chat-comments').annotationEdit).toEqual({ text: 'saved' });
        storage.mockRestore();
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
