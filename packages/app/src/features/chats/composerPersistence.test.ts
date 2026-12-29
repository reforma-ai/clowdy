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

    it('moves the place in the queue with the words of an edited message', async () => {
        const drafts = await import('./composerDrafts');
        const { existingState, updateExisting } = await import('./existingChatJournal');
        const queuePlace = { mode: 'queue' as const, after: ['q-1'] };
        const note = 'question:chat:round:';

        drafts.saveDraft('chat', plainTextToDoc('Edited'));
        updateExisting('chat', { queuePlace });
        expect(drafts.moveDraftToNote('chat', note)).toBe(true);
        expect([existingState('chat').queuePlace, existingState(note).queuePlace]).toEqual([undefined, queuePlace]);

        expect(drafts.restoreQuestionDraft(note, 'chat')).toBe(true);
        expect([existingState('chat').queuePlace, existingState(note).queuePlace]).toEqual([queuePlace, undefined]);
    });

    it('gives up the place in the queue when another device takes the draft, not when its own clear comes back', async () => {
        const drafts = await import('./composerDrafts');
        const { composerDraftSync } = await import('./draftSync');
        const { existingState, updateExisting } = await import('./existingChatJournal');
        const queuePlace = { mode: 'queue' as const, after: ['q-1'] };

        updateExisting('chat', { doc: drafts.draftOf('chat'), queuePlace });
        composerDraftSync.applyRemoteDelete('chat', 'local', 'p1');
        expect(existingState('chat').queuePlace).toEqual(queuePlace);

        updateExisting('chat', { doc: plainTextToDoc('Edited') });
        composerDraftSync.applyRemoteDelete('chat', 'local', 'p1');
        expect(existingState('chat').queuePlace).toBeUndefined();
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

    it('debounces typing, flushes on blur/ready-file/reply/clear, and excludes uploading and local recovery fields', async () => {
        vi.useFakeTimers();
        try {
            const drafts = await import('./composerDrafts');
            const files = await import('./composerFiles');
            const quotes = await import('./composerQuotes');
            const journal = await import('./existingChatJournal');
            const sync = await import('./draftSync');

            let revision = 0;
            const upserts: Array<{ key: string; body: unknown }> = [];
            const deletes: string[] = [];
            const transport = {
                upsertComposerDraft: vi.fn(async (_projectId: string, key: string, body: unknown) => {
                    upserts.push({ key, body });
                    const typed = body as {
                        chatId: string;
                        doc: import('@clowdy/protocol').SyncedComposerDoc;
                        files: import('@clowdy/protocol').SyncedDraftFile[];
                        reply?: import('@clowdy/protocol').SyncedReplyMessage;
                    };
                    return { key, projectId: 'p1', ...typed, revision: ++revision, updatedAt: 100 };
                }),
                deleteComposerDraft: vi.fn(async (_projectId: string, key: string) => {
                    deletes.push(key);
                }),
            } as unknown as import('../../daemon/transport').Transport;

            const unregister = sync.composerDraftSync.registerAdapter({
                resolveTarget: chatId =>
                    chatId === 'chat-sync' ? { daemonId: 'local', projectId: 'p1', transport } : undefined,
            });

            // Local-only recovery state must never be pushed.
            journal.updateExisting('chat-sync', {
                sessionHandoff: { from: 'claude', choice: { engine: 'codex', model: 'gpt-5' } },
                annotationEdit: { text: 'local comment' },
                annotationCaptures: ['pin-1'],
            });

            // Typing debounces for 400ms; edit:* keys never sync.
            drafts.saveDraft(drafts.editDraftKey('chat-sync', 'i1'), plainTextToDoc('Inline edit'));
            drafts.saveDraft('chat-sync', plainTextToDoc('Hello'));
            vi.advanceTimersByTime(300);
            expect(upserts).toHaveLength(0);

            // Blur flushes immediately before the 400ms debounce expires.
            sync.setComposerDraftFocused('chat-sync', true);
            sync.setComposerDraftFocused('chat-sync', false);
            await vi.waitFor(() => expect(upserts).toHaveLength(1));
            expect(upserts[0]).toEqual({
                key: 'chat-sync',
                body: { chatId: 'chat-sync', doc: plainTextToDoc('Hello'), files: [] },
            });

            // Uploading files and preview-only updates must NOT trigger PUTs; ready files flush immediately.
            const attachment = { id: 'att-1', name: 'spec.png', mediaType: 'image/png', size: 10 };
            files.setFiles('chat-sync', [
                {
                    key: 'f1',
                    name: 'spec.png',
                    mediaType: 'image/png',
                    size: 10,
                    status: 'uploading',
                    preview: 'blob:1',
                },
            ]);
            expect(upserts).toHaveLength(1);

            files.patchFile('chat-sync', 'f1', { status: 'ready', attachment });
            await vi.waitFor(() => expect(upserts).toHaveLength(2));
            expect(upserts[1]!.body).toEqual({
                chatId: 'chat-sync',
                doc: plainTextToDoc('Hello'),
                files: [{ key: 'f1', name: 'spec.png', mediaType: 'image/png', size: 10, attachment }],
            });

            // Preview load does not re-PUT.
            files.patchFile('chat-sync', 'f1', { preview: 'blob:2' });
            expect(upserts).toHaveLength(2);

            // Reply quote flushes immediately.
            quotes.setReplyQuote('chat-sync', { role: 'assistant', text: 'Quoted', itemId: 'm1', chatId: 'chat-sync' });
            await vi.waitFor(() => expect(upserts).toHaveLength(3));
            expect(upserts[2]!.body).toMatchObject({
                reply: { role: 'assistant', text: 'Quoted', itemId: 'm1', chatId: 'chat-sync' },
            });

            // Clearing doc + files + reply sends DELETE once empty.
            drafts.dropDraft('chat-sync');
            await vi.waitFor(() => expect(upserts).toHaveLength(4));
            files.takeFiles('chat-sync');
            await vi.waitFor(() => expect(upserts).toHaveLength(5));
            quotes.dropReplyQuote('chat-sync');
            await vi.waitFor(() => expect(deletes).toEqual(['chat-sync']));

            unregister();
        } finally {
            vi.useRealTimers();
        }
    });

    it('guards focused dirty input, preserves local recovery/uploading state on remote hydration, and handles delete+recreate revision reset', async () => {
        vi.useFakeTimers();
        try {
            const drafts = await import('./composerDrafts');
            const files = await import('./composerFiles');
            const quotes = await import('./composerQuotes');
            const journal = await import('./existingChatJournal');
            const sync = await import('./draftSync');

            let revision = 0;
            const transport = {
                upsertComposerDraft: vi.fn(async (_projectId: string, key: string, body: unknown) => {
                    const typed = body as {
                        chatId: string;
                        doc: import('@clowdy/protocol').SyncedComposerDoc;
                        files: import('@clowdy/protocol').SyncedDraftFile[];
                        reply?: import('@clowdy/protocol').SyncedReplyMessage;
                    };
                    return { key, projectId: 'p1', ...typed, revision: ++revision, updatedAt: 100 };
                }),
                deleteComposerDraft: vi.fn(async () => undefined),
            } as unknown as import('../../daemon/transport').Transport;
            const unregister = sync.composerDraftSync.registerAdapter({
                resolveTarget: () => ({ daemonId: 'local', projectId: 'p1', transport }),
            });

            // Seed local-only fields + an uploading file.
            const pending = {
                command: { type: 'chat.send' as const, requestId: 'req-1', chatId: 'chat-guard', text: 'sending' },
                doc: plainTextToDoc('sending'),
                files: [],
            };
            journal.updateExisting('chat-guard', {
                sessionHandoff: { from: 'claude', choice: { engine: 'codex', model: 'gpt-5' } },
                annotationEdit: { text: 'note' },
                annotationCaptures: ['cap-1'],
            });
            files.setFiles('chat-guard', [
                { key: 'up-1', name: 'up.txt', mediaType: 'text/plain', size: 2, status: 'uploading' },
            ]);

            // Remote rev 2 hydrates cleanly when unfocused and preserves uploading + local-only fields.
            const remoteAtt = { id: 'att-r1', name: 'remote.txt', mediaType: 'text/plain', size: 5 };
            expect(
                sync.composerDraftSync.applyRemoteDraft({
                    key: 'chat-guard',
                    projectId: 'p1',
                    chatId: 'chat-guard',
                    doc: plainTextToDoc('From web') as import('@clowdy/protocol').SyncedComposerDoc,
                    files: [{ key: 'r1', name: 'remote.txt', mediaType: 'text/plain', size: 5, attachment: remoteAtt }],
                    reply: { role: 'user', text: 'Hi' },
                    revision: 2,
                    updatedAt: 200,
                })
            ).toBe(true);
            expect(drafts.messageOf(drafts.draftOf('chat-guard'))).toBe('From web');
            expect(files.filesOf('chat-guard').map(f => [f.key, f.status])).toEqual([
                ['r1', 'ready'],
                ['up-1', 'uploading'],
            ]);
            expect(quotes.replyQuoteOf('chat-guard')).toEqual({ role: 'user', text: 'Hi' });
            expect(journal.existingState('chat-guard')).toMatchObject({
                sessionHandoff: { from: 'claude' },
                annotationEdit: { text: 'note' },
                annotationCaptures: ['cap-1'],
            });

            // Stale revision <= 2 is ignored.
            expect(
                sync.composerDraftSync.applyRemoteDraft({
                    key: 'chat-guard',
                    projectId: 'p1',
                    chatId: 'chat-guard',
                    doc: plainTextToDoc('Stale') as import('@clowdy/protocol').SyncedComposerDoc,
                    files: [],
                    revision: 2,
                    updatedAt: 201,
                })
            ).toBe(false);
            expect(drafts.messageOf(drafts.draftOf('chat-guard'))).toBe('From web');

            // Focused with dirty local edits must NOT be clobbered by rev 3.
            sync.setComposerDraftFocused('chat-guard', true);
            drafts.saveDraft('chat-guard', plainTextToDoc('Local typing'));
            expect(
                sync.composerDraftSync.applyRemoteDraft({
                    key: 'chat-guard',
                    projectId: 'p1',
                    chatId: 'chat-guard',
                    doc: plainTextToDoc('Concurrent remote') as import('@clowdy/protocol').SyncedComposerDoc,
                    files: [],
                    revision: 3,
                    updatedAt: 205,
                })
            ).toBe(false);
            expect(drafts.messageOf(drafts.draftOf('chat-guard'))).toBe('Local typing');

            // Flushing local typing wins with a newer revision.
            revision = 3;
            sync.setComposerDraftFocused('chat-guard', false);
            await vi.waitFor(() => expect(transport.upsertComposerDraft).toHaveBeenCalledTimes(1));
            expect(drafts.messageOf(drafts.draftOf('chat-guard'))).toBe('Local typing');

            // PendingSend blocks remote overwrite until cleared.
            journal.updateExisting('chat-guard', { pending });
            expect(
                sync.composerDraftSync.applyRemoteDraft({
                    key: 'chat-guard',
                    projectId: 'p1',
                    chatId: 'chat-guard',
                    doc: plainTextToDoc('Blocked by pending') as import('@clowdy/protocol').SyncedComposerDoc,
                    files: [],
                    revision: 5,
                    updatedAt: 210,
                })
            ).toBe(false);
            journal.updateExisting('chat-guard', { pending: undefined });

            // Remote delete clears synced fields, keeps uploading file, and resets revision so a recreated rev 1 hydrates.
            expect(sync.composerDraftSync.applyRemoteDelete('chat-guard', 'local', 'p1')).toBe(true);
            expect(drafts.messageOf(drafts.draftOf('chat-guard'))).toBe('');
            expect(files.filesOf('chat-guard').map(f => [f.key, f.status])).toEqual([['up-1', 'uploading']]);
            expect(
                sync.composerDraftSync.applyRemoteDraft({
                    key: 'chat-guard',
                    projectId: 'p1',
                    chatId: 'chat-guard',
                    doc: plainTextToDoc('Recreated') as import('@clowdy/protocol').SyncedComposerDoc,
                    files: [],
                    revision: 1,
                    updatedAt: 300,
                })
            ).toBe(true);
            expect(drafts.messageOf(drafts.draftOf('chat-guard'))).toBe('Recreated');

            unregister();
        } finally {
            vi.useRealTimers();
        }
    });

    it('migrates non-empty local drafts once on ProjectSnapshot load without overwriting existing daemon drafts', async () => {
        const drafts = await import('./composerDrafts');
        const sync = await import('./draftSync');

        drafts.saveDraft('chat-local', plainTextToDoc('Local only'));
        drafts.saveDraft('question:chat-local:q1', plainTextToDoc('Question draft'));
        drafts.saveDraft('chat-remote', plainTextToDoc('Old local'));

        const pushed: Array<{ key: string; text: string }> = [];
        const transport = {
            upsertComposerDraft: vi.fn(
                async (
                    _projectId: string,
                    key: string,
                    body: { chatId: string; doc: import('@clowdy/protocol').SyncedComposerDoc; files: [] }
                ) => {
                    pushed.push({ key, text: drafts.messageOf(body.doc) });
                    return { key, projectId: 'p1', ...body, revision: 1, updatedAt: 100 };
                }
            ),
            deleteComposerDraft: vi.fn(async () => undefined),
        } as unknown as import('../../daemon/transport').Transport;
        const unregister = sync.composerDraftSync.registerAdapter({
            resolveTarget: () => ({ daemonId: 'local', projectId: 'p1', transport }),
        });

        const chatIds = new Set(['chat-local', 'chat-remote']);
        const remote = [
            {
                key: 'chat-remote',
                projectId: 'p1',
                chatId: 'chat-remote',
                doc: plainTextToDoc('Daemon wins') as import('@clowdy/protocol').SyncedComposerDoc,
                files: [],
                revision: 2,
                updatedAt: 200,
            },
        ];

        sync.composerDraftSync.reconcileProjectSnapshot('local', 'p1', remote, chatIds);
        await vi.waitFor(() => expect(pushed).toHaveLength(2));
        expect(pushed.sort((a, b) => a.key.localeCompare(b.key))).toEqual([
            { key: 'chat-local', text: 'Local only' },
            { key: 'question:chat-local:q1', text: 'Question draft' },
        ]);
        expect(drafts.messageOf(drafts.draftOf('chat-remote'))).toBe('Daemon wins');

        // Second snapshot does not re-migrate.
        sync.composerDraftSync.reconcileProjectSnapshot('local', 'p1', remote, chatIds);
        expect(pushed).toHaveLength(2);

        unregister();
    });

    it('flushes an immediate clear after an in-flight upsert without waiting for debounce and ignores project-404 when checking daemon support', async () => {
        vi.useFakeTimers();
        try {
            const drafts = await import('./composerDrafts');
            const files = await import('./composerFiles');
            const sync = await import('./draftSync');
            const { TransportError } = await import('../../daemon/transport');

            let resolveUpsert!: (value: import('@clowdy/protocol').SyncedComposerDraft) => void;
            let project404Once = true;
            const deletes: string[] = [];
            const transport = {
                upsertComposerDraft: vi.fn((projectId: string, key: string, body: unknown) => {
                    if (projectId === 'deleted-p' && project404Once) {
                        project404Once = false;
                        return Promise.reject(new TransportError('Project deleted-p not found', 404));
                    }
                    const typed = body as {
                        chatId: string;
                        doc: import('@clowdy/protocol').SyncedComposerDoc;
                        files: import('@clowdy/protocol').SyncedDraftFile[];
                    };
                    if (key === 'question:c-imm:q1') {
                        return new Promise<import('@clowdy/protocol').SyncedComposerDraft>(resolve => {
                            resolveUpsert = resolve;
                        });
                    }
                    return Promise.resolve({ key, projectId, ...typed, revision: 1, updatedAt: 100 });
                }),
                deleteComposerDraft: vi.fn(async (_projectId: string, key: string) => {
                    deletes.push(key);
                }),
            } as unknown as import('../../daemon/transport').Transport;

            const unregister = sync.composerDraftSync.registerAdapter({
                resolveTarget: chatId =>
                    chatId === 'c-other'
                        ? { daemonId: 'local', projectId: 'deleted-p', transport }
                        : { daemonId: 'local', projectId: 'p1', transport },
            });

            // Project 404 must not disable sync for other chats/projects on the same daemon.
            drafts.saveDraft('c-other', plainTextToDoc('Oops'));
            await sync.composerDraftSync.flushKey('c-other');
            drafts.saveDraft('c-ok', plainTextToDoc('Still works'));
            await sync.composerDraftSync.flushKey('c-ok');
            expect(transport.upsertComposerDraft).toHaveBeenCalledWith(
                'p1',
                'c-ok',
                expect.objectContaining({ chatId: 'c-ok' })
            );

            // dropDraft starts an immediate PUT while files remain; takeFiles right after must flush DELETE immediately once PUT resolves.
            const attachment = { id: 'att-imm', name: 'a.txt', mediaType: 'text/plain', size: 1 };
            files.setFiles('question:c-imm:q1', [
                { key: 'f1', name: 'a.txt', mediaType: 'text/plain', size: 1, status: 'ready', attachment },
            ]);
            await vi.waitFor(() => expect(transport.upsertComposerDraft).toHaveBeenCalledTimes(3));
            resolveUpsert({
                key: 'question:c-imm:q1',
                projectId: 'p1',
                chatId: 'c-imm',
                doc: plainTextToDoc('Answer') as import('@clowdy/protocol').SyncedComposerDoc,
                files: [{ key: 'f1', name: 'a.txt', mediaType: 'text/plain', size: 1, attachment }],
                revision: 1,
                updatedAt: 100,
            });
            await Promise.resolve();

            drafts.saveDraft('question:c-imm:q1', plainTextToDoc('Answer'));
            await vi.waitFor(() => expect(transport.upsertComposerDraft).toHaveBeenCalledTimes(3));
            vi.advanceTimersByTime(400);
            drafts.dropDraft('question:c-imm:q1');
            files.takeFiles('question:c-imm:q1');

            resolveUpsert({
                key: 'question:c-imm:q1',
                projectId: 'p1',
                chatId: 'c-imm',
                doc: plainTextToDoc('') as import('@clowdy/protocol').SyncedComposerDoc,
                files: [{ key: 'f1', name: 'a.txt', mediaType: 'text/plain', size: 1, attachment }],
                revision: 2,
                updatedAt: 101,
            });
            // DELETE flushes immediately without advancing fake timers by 400ms.
            await vi.waitFor(() => expect(deletes).toEqual(['question:c-imm:q1']));

            unregister();
        } finally {
            vi.useRealTimers();
        }
    });
});
