import { docToPlainText, emptyComposerDoc, plainTextToDoc } from '@clowdy/components/RichInput';
import { autorun } from 'mobx';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { setFiles } from '../features/chats/composerFiles';
import { NewChatDrafts } from './NewChatDrafts';

import type { SyncedNewChatDraft } from '@clowdy/protocol';
import type { Transport } from '../daemon/transport';
import type { KeyValueStorage } from './storage';

function memory(): KeyValueStorage & { data: Map<string, string> } {
    const data = new Map<string, string>();
    return { data, getItem: key => data.get(key) ?? null, setItem: (key, value) => void data.set(key, value) };
}
const text = (value: string) => plainTextToDoc(value);

describe('NewChatDrafts', () => {
    it('migrates chosen computer drafts once while preserving remote, unchosen and web drafts', () => {
        const storage = memory();
        const before = new NewChatDrafts('p', storage);
        const chosen = before.createWithDoc('folder', null, text('chosen'));
        const remote = before.createWithDoc('folder', null, text('remote'), 'peer');
        const unchosen = before.createWithDoc(null, null, text('unchosen'));
        before.dispose();
        const webStorage = memory();
        webStorage.setItem('new-chat-drafts:p', storage.getItem('new-chat-drafts:p')!);
        const sync = { localDaemonId: 'computer', resolveTarget: () => undefined };
        const restored = new NewChatDrafts('p', storage, sync);
        expect(restored.get(chosen.id)?.daemonId).toBe('computer');
        expect(restored.get(remote.id)?.daemonId).toBe('peer');
        expect(restored.get(unchosen.id)?.daemonId).toBeUndefined();
        const web = new NewChatDrafts('p', webStorage);
        expect(web.get(chosen.id)?.daemonId).toBeUndefined();
        restored.dispose();
        web.dispose();
        const again = new NewChatDrafts('p', storage, sync);
        expect(again.get(chosen.id)?.daemonId).toBe('computer');
        again.dispose();
    });

    it('hands a draft with only words, which names no device, to this computer at the first sync', async () => {
        const upsertNewChatDraft = vi.fn(async (_project: string, draft: Record<string, unknown>) => ({
            ...draft,
            projectId: 'p',
            revision: 1,
            updatedAt: 1,
        }));
        const drafts = new NewChatDrafts('p', memory(), {
            localDaemonId: 'computer',
            resolveTarget: (projectId, daemonId = 'computer') => ({
                daemonId,
                projectId,
                transport: { upsertNewChatDraft } as unknown as Transport,
            }),
        });
        const words = drafts.createWithDoc(null, null, text('only words'));
        upsertNewChatDraft.mockClear();
        drafts.reconcileRemoteSnapshot('peer', 'p', []);
        expect(upsertNewChatDraft).not.toHaveBeenCalled();
        drafts.reconcileRemoteSnapshot('computer', 'p', []);
        await vi.waitFor(() => expect(upsertNewChatDraft).toHaveBeenCalled());
        expect(JSON.stringify(upsertNewChatDraft.mock.calls[0])).toContain(words.id);
        drafts.dispose();
    });

    it('keeps documents for separate places and reopens a target', () => {
        const drafts = new NewChatDrafts('p', memory());
        const first = drafts.createOrOpen('folder', null);
        const second = drafts.createOrOpen('folder', { mode: 'new', base: 'main' });
        drafts.updateDoc(first.id, text('First'));
        drafts.updateDoc(second.id, text('Second'));
        expect([drafts.createOrOpen('folder', null).id, drafts.get(first.id)?.doc, drafts.get(second.id)?.doc]).toEqual(
            [first.id, text('First'), text('Second')]
        );
        expect(first.id).not.toBe(second.id);
    });
    it('moves to an occupied place without replacing either document', () => {
        const drafts = new NewChatDrafts('p', memory());
        const first = drafts.createOrOpen('a', null);
        const second = drafts.createOrOpen('b', null);
        drafts.updateDoc(first.id, text('First'));
        drafts.updateDoc(second.id, text('Second'));
        drafts.updatePlace(first.id, 'b', null);
        expect(drafts.drafts).toEqual([
            { id: first.id, folderId: 'b', workspace: null, doc: text('First') },
            { id: second.id, folderId: 'b', workspace: null, doc: text('Second') },
        ]);
    });
    it("keeps one draft for a task, which is reopened with what was written in it and is no place's page", () => {
        const drafts = new NewChatDrafts('p', memory());
        const first = drafts.forTask('t-1', text('Complete task CAR-1'), { mode: 'new' });

        drafts.updateDoc(first.id, text('Complete task CAR-1, and the footer'));

        expect(drafts.forTask('t-1', text('Complete task CAR-1'), { mode: 'new' }).id).toBe(first.id);
        expect(drafts.get(first.id)?.doc).toEqual(text('Complete task CAR-1, and the footer'));
        expect(drafts.forTask('t-2', text('Complete task CAR-2'), { mode: 'new' }).id).not.toBe(first.id);
        // A chat opened in the same place is not made for the task.
        expect(drafts.createOrOpen(null, { mode: 'new' }).id).not.toBe(first.id);
        expect(drafts.findPlace(null, { mode: 'new' })?.taskId).toBeUndefined();
    });
    it('updates a stale daemonId on an existing task draft when a new daemonId is supplied', () => {
        const drafts = new NewChatDrafts('p', memory());
        const created = drafts.forTask('t-1', text('Complete task CAR-1'), { mode: 'new' }, 'enrolled:team:m_offline');
        drafts.updatePlace(created.id, 'fld_old', created.workspace, 'enrolled:team:m_offline');

        const updated = drafts.forTask('t-1', text('Complete task CAR-1'), { mode: 'new' }, 'enrolled:team:m_online');
        expect(updated.id).toBe(created.id);
        expect(updated.daemonId).toBe('enrolled:team:m_online');
        expect(updated.folderId).toBeNull();

        // Omitting daemonId preserves the existing daemon choice.
        const kept = drafts.forTask('t-1', text('Complete task CAR-1'), { mode: 'new' });
        expect(kept.daemonId).toBe('enrolled:team:m_online');
    });
    it('restores the task of a draft after a restart', () => {
        const storage = memory();
        const draft = new NewChatDrafts('p', storage).forTask('t-1', text('Complete task CAR-1'), { mode: 'new' });

        expect(new NewChatDrafts('p', storage).get(draft.id)).toEqual({
            id: draft.id,
            folderId: null,
            workspace: { mode: 'new' },
            doc: text('Complete task CAR-1'),
            taskId: 't-1',
        });
    });
    it('removes only the selected draft', () => {
        const drafts = new NewChatDrafts('p', memory());
        const first = drafts.createOrOpen('a', null);
        const second = drafts.createOrOpen('b', null);
        drafts.updateDoc(second.id, text('Keep'));
        drafts.remove(first.id);
        expect([drafts.get(first.id), drafts.get(second.id)?.doc]).toEqual([undefined, text('Keep')]);
    });
    it('restores nonempty documents by project and drops empty drafts', () => {
        const storage = memory();
        const drafts = new NewChatDrafts('p', storage);
        const first = drafts.createOrOpen('a', { mode: 'new', branchName: 'feature' });
        drafts.updateDoc(first.id, text('Saved'));
        drafts.createOrOpen('b', null);
        expect([new NewChatDrafts('p', storage).drafts, new NewChatDrafts('other', storage).drafts]).toEqual([
            [{ id: first.id, folderId: 'a', workspace: { mode: 'new', branchName: 'feature' }, doc: text('Saved') }],
            [],
        ]);
        drafts.updateDoc(first.id, emptyComposerDoc());
        expect(new NewChatDrafts('p', storage).drafts).toEqual([]);
    });
    it('restores a draft fast mode opt-in and clears it when the provider changes', () => {
        const storage = memory();
        const drafts = new NewChatDrafts('p', storage);
        const draft = drafts.createOrOpen(null, null);
        drafts.updateDoc(draft.id, text('Saved'));
        drafts.updateHandoffChoice(draft.id, 'codex', 'gpt-6.2-sol', 'low', true);

        const restored = new NewChatDrafts('p', storage);
        expect(restored.get(draft.id)?.fast).toBe(true);
        restored.updateEngine(draft.id, 'claude');
        expect(new NewChatDrafts('p', storage).get(draft.id)?.fast).toBeUndefined();
    });

    it('restores an attachment-only pending first message and its request after restart', () => {
        const storage = memory();
        const drafts = new NewChatDrafts('p', storage);
        const draft = drafts.createOrOpen(null, null);
        const create = { type: 'chat.create' as const, projectId: 'p', requestId: 'create-request-1' };
        const firstMessage = {
            text: '',
            attachmentIds: ['file-1'],
            mode: 'steer' as const,
            editorContext: { path: '/work/doc.md', dirty: false },
        };
        expect(drafts.updateOperation(draft.id, create, undefined, firstMessage)).toBe(true);
        expect(new NewChatDrafts('p', storage).get(draft.id)).toMatchObject({ operation: create, firstMessage });
    });

    it('stores attachment-only drafts and removal in the same project record', () => {
        const storage = memory();
        const drafts = new NewChatDrafts('files-project', storage);
        const draft = drafts.createOrOpen(null, null);
        const file = { key: 'one', name: 'a.txt', mediaType: 'text/plain', size: 1, status: 'uploading' as const };
        expect(setFiles(`@new-chat:files-project:${draft.id}`, [file])).toBe(true);
        expect(new NewChatDrafts('files-project', storage).get(draft.id)).toMatchObject({
            files: [{ key: 'one', name: 'a.txt' }],
            hasFiles: true,
        });
        expect(setFiles(`@new-chat:files-project:${draft.id}`, [])).toBe(true);
        expect(new NewChatDrafts('files-project', storage).get(draft.id)).toBeUndefined();
    });

    it('migrates legacy files even if the old presence flag was never written', () => {
        const storage = memory();
        storage.setItem(
            'new-chat-drafts:migrate',
            JSON.stringify([{ id: 'old', folderId: null, workspace: null, doc: emptyComposerDoc() }])
        );
        storage.setItem(
            'clowdy:composer-files:@new-chat:migrate:old',
            JSON.stringify([{ key: 'a', name: 'a.txt', mediaType: 'text/plain', size: 1 }])
        );
        const draft = new NewChatDrafts('migrate', storage);
        expect(draft.get('old')?.files).toMatchObject([{ key: 'a' }]);
        draft.updateDoc('old', text('Keep'));
        storage.data.delete('clowdy:composer-files:@new-chat:migrate:old');
        expect(new NewChatDrafts('migrate', storage).get('old')).toMatchObject({
            doc: text('Keep'),
            files: [{ key: 'a' }],
        });
    });

    it('migrates independent drafts without restoring a removed file into another draft', () => {
        const storage = memory();
        storage.setItem(
            'new-chat-drafts:migrate-two',
            JSON.stringify([
                { id: 'first', folderId: null, workspace: null, doc: text('First') },
                { id: 'second', folderId: 'folder', workspace: null, doc: text('Second') },
            ])
        );
        storage.setItem(
            'clowdy:composer-files:@new-chat:migrate-two:first',
            JSON.stringify([{ key: 'a', name: 'a.txt', mediaType: 'text/plain', size: 1 }])
        );
        storage.setItem(
            'clowdy:composer-files:@new-chat:migrate-two:second',
            JSON.stringify([{ key: 'b', name: 'b.txt', mediaType: 'text/plain', size: 1 }])
        );
        const drafts = new NewChatDrafts('migrate-two', storage);
        expect(drafts.updateFiles('first', [])).toBe(true);
        const reloaded = new NewChatDrafts('migrate-two', storage);
        expect([reloaded.get('first')?.files, reloaded.get('second')?.files]).toEqual([
            [],
            [{ key: 'b', name: 'b.txt', mediaType: 'text/plain', size: 1 }],
        ]);
    });

    it('keeps the document and files with each pending first-message transition after reload', () => {
        const storage = memory();
        const drafts = new NewChatDrafts('transitions', storage);
        const draft = drafts.createOrOpen(null, null);
        const attachment = { id: 'a-1', name: 'a.txt', mediaType: 'text/plain', size: 1 };
        drafts.updateDoc(draft.id, text('First'));
        drafts.updateFiles(draft.id, [{ key: 'a', ...attachment, status: 'ready', attachment }]);
        const first = { text: 'First', attachmentIds: ['a-1'] };
        const create = { type: 'chat.create' as const, projectId: 'transitions', requestId: 'create-1' };
        expect(drafts.updateOperation(draft.id, create, undefined, first, [attachment])).toBe(true);
        expect(new NewChatDrafts('transitions', storage).get(draft.id)).toMatchObject({
            doc: text('First'),
            files: [{ attachment }],
            operation: create,
            firstMessage: first,
        });
        const chat = {
            id: 'chat',
            projectId: 'transitions',
            title: 'Chat',
            mode: 'autopilot' as const,
            createdAt: 1,
            updatedAt: 1,
        };
        expect(drafts.updateOperation(draft.id, undefined, chat)).toBe(true);
        const send = { type: 'chat.send' as const, chatId: 'chat', requestId: 'send-request-1', ...first };
        expect(drafts.updateOperation(draft.id, send)).toBe(true);
        expect(new NewChatDrafts('transitions', storage).get(draft.id)).toMatchObject({
            doc: text('First'),
            files: [{ attachment }],
            operation: send,
            firstMessage: first,
            createdChat: chat,
        });
    });

    it('retains the durable draft when file removal or final cleanup cannot be written', () => {
        const storage = memory();
        const drafts = new NewChatDrafts('failed-write', storage);
        const draft = drafts.createOrOpen(null, null);
        const file = { key: 'a', name: 'a.txt', mediaType: 'text/plain', size: 1, status: 'uploading' as const };
        expect(drafts.updateFiles(draft.id, [file])).toBe(true);
        const save = storage.setItem;
        storage.setItem = () => {
            throw new Error('quota');
        };
        expect(drafts.updateFiles(draft.id, [])).toBe(false);
        expect(drafts.remove(draft.id)).toBe(false);
        storage.setItem = save;
        expect(new NewChatDrafts('failed-write', storage).get(draft.id)).toMatchObject({ files: [{ key: 'a' }] });
    });

    it('refuses to journal an operation when storage fails', () => {
        const storage = memory();
        const drafts = new NewChatDrafts('p', storage);
        const draft = drafts.createOrOpen(null, null);
        storage.setItem = () => {
            throw new Error('full');
        };
        expect(drafts.updateOperation(draft.id, { type: 'chat.create', projectId: 'p', requestId: 'request-1' })).toBe(
            false
        );
        expect(drafts.get(draft.id)?.operation).toBeUndefined();
    });

    it('keeps attachments and the created chat editable after a definitive refusal and restart', () => {
        const storage = memory();
        const drafts = new NewChatDrafts('p', storage);
        const draft = drafts.createOrOpen(null, null);
        const file = { id: 'file-1', name: 'notes.txt', mediaType: 'text/plain', size: 5 };
        const reply = { role: 'assistant' as const, text: 'The original answer' };
        const chat = {
            id: 'c-1',
            projectId: 'p',
            title: 'Chat',
            mode: 'autopilot' as const,
            createdAt: 1,
            updatedAt: 1,
        };
        drafts.updateDoc(draft.id, text('Please read'));
        expect(
            drafts.updateOperation(
                draft.id,
                { type: 'chat.send', requestId: 'request-1', chatId: chat.id, text: 'Please read' },
                chat,
                { text: 'Please read' },
                [file],
                reply
            )
        ).toBe(true);
        drafts.clearRefused(draft.id);
        const restored = new NewChatDrafts('p', storage).get(draft.id);
        expect(restored).toMatchObject({
            doc: text('Please read'),
            createdChat: chat,
            attachments: [file],
            reply,
        });
        expect(restored?.operation).toBeUndefined();
        expect(restored?.firstMessage).toBeUndefined();
    });

    it('does not persist formatting without content', () => {
        const storage = memory();
        const drafts = new NewChatDrafts('p', storage);
        const list = drafts.createOrOpen('a', null);
        const marked = drafts.createOrOpen('b', null);
        drafts.updateDoc(list.id, {
            type: 'doc',
            content: [{ type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph' }] }] }],
        });
        drafts.updateDoc(marked.id, {
            type: 'doc',
            content: [{ type: 'paragraph', content: [{ type: 'text', text: '  ', marks: [{ type: 'bold' }] }] }],
        });
        expect(new NewChatDrafts('p', storage).drafts).toEqual([]);
    });
    it('compares Windows paths and other workspace choices by value', () => {
        const drafts = new NewChatDrafts('p', memory());
        const first = drafts.createOrOpen('a', { mode: 'existing', path: 'C:\\Work\\Tree\\' });
        const next = drafts.createOrOpen('a', { mode: 'new', base: 'main', branchPrefix: 'x' });
        expect(drafts.createOrOpen('a', { mode: 'existing', path: 'c:/work/tree' }).id).toBe(first.id);
        expect(drafts.createOrOpen('a', { branchPrefix: 'x', base: 'main', mode: 'new' }).id).toBe(next.id);
        expect(drafts.createOrOpen('a', { mode: 'new', base: 'main', branchPrefix: 'y' }).id).not.toBe(next.id);
    });
    it('ignores malformed storage and continues after storage failures', () => {
        const storage = memory();
        storage.data.set(
            'new-chat-drafts:p',
            JSON.stringify([{ id: 'bad', folderId: null, workspace: null, doc: { type: 'doc', content: [null] } }])
        );
        expect(new NewChatDrafts('p', storage).drafts).toEqual([]);
        storage.data.set('new-chat-drafts:p', '{');
        expect(new NewChatDrafts('p', storage).drafts).toEqual([]);
        const blocked: KeyValueStorage = {
            getItem: () => {
                throw new Error();
            },
            setItem: () => {
                throw new Error();
            },
        };
        const drafts = new NewChatDrafts('p', blocked);
        const draft = drafts.createOrOpen(null, null);
        drafts.updateDoc(draft.id, text('Still here'));
        expect(docToPlainText(drafts.get(draft.id)!.doc)).toBe('Still here');
    });
    it('notifies observers about creation, edits, moves and removal', () => {
        const drafts = new NewChatDrafts('p', memory());
        const seen: string[] = [];
        const stop = autorun(() =>
            seen.push(drafts.drafts.map(d => `${d.folderId}:${docToPlainText(d.doc)}`).join(','))
        );
        const draft = drafts.createOrOpen('a', null);
        drafts.updateDoc(draft.id, text('Hello'));
        drafts.updatePlace(draft.id, 'b', null);
        drafts.remove(draft.id);
        stop();
        expect(seen).toEqual(['', 'a:', 'a:Hello', 'b:Hello', '']);
    });

    describe('a letter typed in a draft that has words', () => {
        afterEach(() => vi.useRealTimers());

        it('is kept at once, and the lists that show the drafts are told when the words stop changing', () => {
            vi.useFakeTimers();
            const storage = memory();
            const drafts = new NewChatDrafts('p', storage);
            const draft = drafts.createOrOpen('a', null);
            const seen: number[] = [];
            const stop = autorun(() =>
                seen.push(drafts.drafts.length * 1000 + docToPlainText(drafts.get(draft.id)!.doc).length)
            );

            drafts.updateDoc(draft.id, text('H'));
            // The first words are news at once: the list marks the draft.
            expect(seen).toHaveLength(2);

            drafts.updateDoc(draft.id, text('He'));
            vi.advanceTimersByTime(100);
            drafts.updateDoc(draft.id, text('Hel'));
            vi.advanceTimersByTime(300);
            drafts.updateDoc(draft.id, text('Hell'));

            // Nobody was told of the letters, and every read finds the last one, in memory and in the storage.
            expect(seen).toHaveLength(2);
            expect(docToPlainText(drafts.get(draft.id)!.doc)).toBe('Hell');
            expect(new NewChatDrafts('p', storage).get(draft.id)?.doc).toEqual(text('Hell'));

            vi.advanceTimersByTime(400);
            expect(seen).toEqual([1000, 1001, 1004]);

            // The last words going is news at once as well.
            drafts.updateDoc(draft.id, emptyComposerDoc());
            expect(seen).toHaveLength(4);
            stop();
        });

        it('is told of each letter for the draft of a task, which the list compares with what Start wrote', () => {
            vi.useFakeTimers();
            const drafts = new NewChatDrafts('p', memory());
            const draft = drafts.forTask('t-1', text('Complete task CAR-1'), { mode: 'new' });
            const seen: string[] = [];
            const stop = autorun(() => seen.push(docToPlainText(drafts.get(draft.id)!.doc)));

            drafts.updateDoc(draft.id, text('Complete task CAR-1 now'));

            expect(seen).toEqual(['Complete task CAR-1', 'Complete task CAR-1 now']);
            stop();
        });
    });

    it('drops empty legacy bound drafts and rekeys non-empty ones on restore', () => {
        const storage = memory();
        storage.setItem(
            'new-chat-drafts:legacy',
            JSON.stringify([
                {
                    id: 'empty-bound',
                    folderId: null,
                    workspace: null,
                    doc: emptyComposerDoc(),
                    boundChatId: 'chat-1',
                    annotationCaptures: ['pin-1'],
                },
                {
                    id: 'text-bound',
                    folderId: null,
                    workspace: null,
                    doc: text('Unsent words'),
                    boundChatId: 'chat-2',
                    boundChatMissing: true,
                    annotationEdit: { text: 'stale' },
                },
            ])
        );
        const drafts = new NewChatDrafts('legacy', storage);
        expect(drafts.drafts).toHaveLength(1);
        expect(drafts.get('empty-bound')).toBeUndefined();
        expect(drafts.get('text-bound')).toBeUndefined();
        expect(drafts.drafts[0]).toMatchObject({
            doc: text('Unsent words'),
        });
        expect(drafts.drafts[0]!.id).not.toBe('text-bound');
        expect(drafts.drafts[0]!.annotationEdit).toBeUndefined();
        expect(new NewChatDrafts('legacy', storage).drafts).toHaveLength(1);
    });

    it('does not reuse a draft that is being discarded', () => {
        const drafts = new NewChatDrafts('p', memory());
        const draft = drafts.createOrOpen(null, null);
        expect(drafts.beginDiscard(draft.id)).toBe(true);
        const replacement = drafts.createOrOpen(null, null);
        expect(replacement.id).not.toBe(draft.id);
    });

    it('syncs new-chat drafts with debounce, stamps daemonId on remote hydration, migrates once, and excludes recovery fields', async () => {
        vi.useFakeTimers();
        try {
            const storage = memory();
            const upserts: Array<{ daemonId: string; projectId: string; draftId: string; body: unknown }> = [];
            const deletes: Array<{ daemonId: string; projectId: string; draftId: string }> = [];
            let revision = 0;
            const makeTransport = (daemonId: string) =>
                ({
                    upsertNewChatDraft: vi.fn(
                        async (
                            projectId: string,
                            draftId: string,
                            body: import('@clowdy/protocol').SyncedNewChatDraftInput
                        ) => {
                            upserts.push({ daemonId, projectId, draftId, body });
                            return { id: draftId, projectId, ...body, revision: ++revision, updatedAt: 100 };
                        }
                    ),
                    deleteNewChatDraft: vi.fn(async (projectId: string, draftId: string) => {
                        deletes.push({ daemonId, projectId, draftId });
                    }),
                }) as unknown as import('../daemon/transport').Transport;
            const localTransport = makeTransport('local');
            const peerTransport = makeTransport('enrolled:c1:m1');

            const drafts = new NewChatDrafts('ui-p', storage, {
                resolveTarget: (_uiProjectId, daemonId) =>
                    daemonId === 'enrolled:c1:m1'
                        ? { daemonId, projectId: 'remote-p', isLocal: false, transport: peerTransport }
                        : { daemonId: 'local', projectId: 'local-p', isLocal: true, transport: localTransport },
            });

            // Seed one local non-empty draft and one in-flight operation draft before first snapshot.
            const localDraft = drafts.createOrOpen('f1', { mode: 'new', base: 'main' }, 'local');
            drafts.updateDoc(localDraft.id, text('Migrate me'));
            const pendingDraft = drafts.createOrOpen('f1', null, 'local');
            drafts.updateDoc(pendingDraft.id, text('In flight'));
            drafts.updateOperation(pendingDraft.id, { type: 'chat.create', projectId: 'local-p', requestId: 'req-1' });
            // Clear pending debounce timer from setup to test snapshot migration cleanly.
            vi.clearAllTimers();

            // Reconcile remote peer snapshot: stamps daemonId on remote draft and ignores local-daemon drafts.
            const remoteAtt = { id: 'att-1', name: 'doc.txt', mediaType: 'text/plain', size: 12 };
            drafts.reconcileRemoteSnapshot('enrolled:c1:m1', 'remote-p', [
                {
                    id: 'remote-d1',
                    projectId: 'remote-p',
                    folderId: 'rf1',
                    workspace: { mode: 'existing', path: '/remote/wt' },
                    doc: text('From desktop') as import('@clowdy/protocol').SyncedComposerDoc,
                    files: [{ key: 'k1', name: 'doc.txt', mediaType: 'text/plain', size: 12, attachment: remoteAtt }],
                    attachments: [remoteAtt],
                    reply: { role: 'assistant', text: 'Ref' },
                    engine: 'codex',
                    model: 'gpt-5',
                    effort: 'high',
                    fast: true,
                    taskId: 't-7',
                    revision: 2,
                    updatedAt: 200,
                },
            ]);
            expect(drafts.get('remote-d1')).toMatchObject({
                id: 'remote-d1',
                daemonId: 'enrolled:c1:m1',
                folderId: 'rf1',
                workspace: { mode: 'existing', path: '/remote/wt' },
                doc: text('From desktop'),
                reply: { role: 'assistant', text: 'Ref' },
                engine: 'codex',
                model: 'gpt-5',
                effort: 'high',
                fast: true,
                taskId: 't-7',
            });

            // Reconcile local snapshot: migrates localDraft once, never migrates pendingDraft.
            drafts.reconcileRemoteSnapshot('local', 'local-p', []);
            await vi.waitFor(() => expect(upserts).toHaveLength(1));
            expect(upserts[0]).toMatchObject({
                daemonId: 'local',
                projectId: 'local-p',
                draftId: localDraft.id,
                body: { folderId: 'f1', workspace: { mode: 'new', base: 'main' }, doc: text('Migrate me') },
            });
            expect(upserts[0]!.body).not.toHaveProperty('operation');

            // Typing debounces 400ms before pushing.
            drafts.updateDoc(localDraft.id, text('Edited'));
            vi.advanceTimersByTime(300);
            expect(upserts).toHaveLength(1);
            vi.advanceTimersByTime(100);
            await vi.waitFor(() => expect(upserts).toHaveLength(2));

            // Promoting (setting createdChat) deletes the synced draft on the daemon.
            drafts.updateOperation(localDraft.id, undefined, {
                id: 'chat-new',
                projectId: 'local-p',
                title: 'New',
                mode: 'default',
                createdAt: 1,
                updatedAt: 1,
            });
            expect(deletes).toContainEqual({ daemonId: 'local', projectId: 'local-p', draftId: localDraft.id });

            // Moving a synced draft to another daemon deletes on old daemon and upserts on new daemon.
            drafts.updatePlace('remote-d1', null, null, 'local');
            await vi.waitFor(() =>
                expect(deletes).toContainEqual({
                    daemonId: 'enrolled:c1:m1',
                    projectId: 'remote-p',
                    draftId: 'remote-d1',
                })
            );
            await vi.waitFor(() =>
                expect(upserts.some(item => item.daemonId === 'local' && item.draftId === 'remote-d1')).toBe(true)
            );

            // Removing a synced draft sends DELETE.
            drafts.remove('remote-d1');
            await vi.waitFor(() =>
                expect(deletes).toContainEqual({ daemonId: 'local', projectId: 'local-p', draftId: 'remote-d1' })
            );

            // Syncing a draft with stale extra keys or empty base on workspace still satisfies strict protocol schema.
            const { syncedNewChatDraftInputSchema } = await import('@clowdy/protocol');
            const dirtyDraft = drafts.createWithDoc(
                'f1',
                {
                    mode: 'new',
                    base: '',
                    extraLocalField: 'ignored',
                } as unknown as import('@clowdy/protocol').ChatWorkspaceChoice,
                text('Sanitized')
            );
            await vi.waitFor(() => expect(upserts.some(item => item.draftId === dirtyDraft.id)).toBe(true));
            const sentDirty = upserts.find(item => item.draftId === dirtyDraft.id)!;
            expect(syncedNewChatDraftInputSchema.safeParse(sentDirty.body).success).toBe(true);
            expect(sentDirty.body).toMatchObject({ workspace: { mode: 'new' } });

            drafts.dispose();
        } finally {
            vi.useRealTimers();
        }
    });

    it.each(['mac', 'server'])('cleans up an in-flight draft save when moving to %s', async destination => {
        const sourceSaved = Promise.withResolvers<void>();
        const copies = new Map<string, SyncedNewChatDraft>();
        const makeTransport = (project: string, revision: number, saved?: Promise<void>) => {
            const upsertNewChatDraft = vi.fn<NonNullable<Transport['upsertNewChatDraft']>>(
                async (projectId, id, body) => {
                    await saved;
                    const draft = { ...body, id, projectId, revision, updatedAt: 1 };
                    copies.set(project, draft);
                    return draft;
                }
            );
            const deleteNewChatDraft = vi.fn(async () => {
                copies.delete(project);
            });
            return { upsertNewChatDraft, deleteNewChatDraft };
        };
        const server = makeTransport('server-p', 3, sourceSaved.promise);
        const mac = makeTransport('mac-p', 1);
        const drafts = new NewChatDrafts('ui-p', memory(), {
            resolveTarget: (_projectId, daemonId = 'server') => ({
                daemonId,
                projectId: `${daemonId}-p`,
                transport: (daemonId === 'server' ? server : mac) as unknown as Transport,
            }),
        });

        try {
            const { id } = drafts.createOrOpen(null, null, 'server');
            drafts.updateDoc(id, text('Keep these words'));
            const attachment = { id: 'server-file', name: 'screenshot.png', mediaType: 'image/png', size: 12 };
            const file = { ...attachment, key: 'screenshot', status: 'ready' as const, attachment };
            drafts.updateFiles(id, [file]);
            const [, , sourceBody] = server.upsertNewChatDraft.mock.calls[0]!;
            expect(sourceBody.files[0]?.attachment.id).toBe('server-file');

            drafts.updatePlace(id, null, null, 'mac');
            if (destination === 'server') drafts.updatePlace(id, null, null, 'server');
            const destinationFile = `new-${destination}-file`;
            drafts.updateFiles(id, [{ ...file, attachment: { ...attachment, id: destinationFile } }]);
            sourceSaved.resolve();

            await vi.waitFor(() =>
                expect(copies.get(`${destination}-p`)?.files[0]?.attachment.id).toBe(destinationFile)
            );
            expect(copies.size).toBe(1);
            expect(server.deleteNewChatDraft).toHaveBeenCalledWith('server-p', id);

            // A delayed source event must not move the open draft back or clear the destination copy.
            if (destination === 'mac') {
                const staleSource = { ...sourceBody, id, projectId: 'server-p', revision: 3, updatedAt: 1 };
                expect(drafts.applyRemoteDraft(staleSource, 'server', 'server')).toBe(false);
            }
            expect(drafts.applyRemoteDelete(id, 'server', 'server-p')).toBe(false);
            expect(drafts.get(id)).toMatchObject({ daemonId: destination, doc: text('Keep these words') });
            expect(drafts.remove(id)).toBe(true);
            await vi.waitFor(() => expect(copies.size).toBe(0));
        } finally {
            sourceSaved.resolve();
            drafts.dispose();
        }
    });

    it('drops a previously synced draft absent from the initial snapshot after reload instead of resurrecting it', async () => {
        const storage = memory();
        const upsertNewChatDraft = vi.fn<NonNullable<Transport['upsertNewChatDraft']>>(
            async (projectId, draftId, body) => ({
                ...body,
                id: draftId,
                projectId,
                revision: 1,
                updatedAt: 100,
            })
        );
        const firstSession = new NewChatDrafts('ui-p', storage, {
            localDaemonId: 'local',
            resolveTarget: () => ({
                daemonId: 'local',
                projectId: 'local-p',
                transport: { upsertNewChatDraft } as unknown as Transport,
            }),
        });
        firstSession.applyRemoteDraft(
            {
                id: 'synced-elsewhere',
                projectId: 'local-p',
                folderId: null,
                workspace: null,
                doc: text('Sent on mobile') as import('@clowdy/protocol').SyncedComposerDoc,
                files: [],
                attachments: [],
                revision: 2,
                updatedAt: 200,
            },
            'local',
            'local'
        );
        firstSession.dispose();

        // After reload, the daemon snapshot no longer contains the draft because another device sent it.
        const reloaded = new NewChatDrafts('ui-p', storage, {
            localDaemonId: 'local',
            resolveTarget: () => ({
                daemonId: 'local',
                projectId: 'local-p',
                transport: { upsertNewChatDraft } as unknown as Transport,
            }),
        });
        expect(reloaded.get('synced-elsewhere')).toBeDefined();
        reloaded.reconcileRemoteSnapshot('local', 'local-p', []);

        expect(reloaded.get('synced-elsewhere')).toBeUndefined();
        expect(upsertNewChatDraft).not.toHaveBeenCalled();
        reloaded.dispose();
    });

    it('rekeys a draft with unsynced local edits when the daemon rejects upsert with 409', async () => {
        const { TransportError } = await import('../daemon/transport');
        const storage = memory();
        const syncedIds: string[] = [];
        const rekeyed: Array<[string, string]> = [];
        const upsertNewChatDraft = vi.fn<NonNullable<Transport['upsertNewChatDraft']>>(
            async (projectId, draftId, body) => {
                if (draftId === 'bound-id') {
                    throw new TransportError('This draft already belongs to a chat', 409);
                }
                syncedIds.push(draftId);
                return { ...body, id: draftId, projectId, revision: 1, updatedAt: 100 };
            }
        );

        const firstSession = new NewChatDrafts('ui-p', storage, {
            localDaemonId: 'local',
            resolveTarget: () => ({
                daemonId: 'local',
                projectId: 'local-p',
                transport: { upsertNewChatDraft } as unknown as Transport,
            }),
        });
        firstSession.applyRemoteDraft(
            {
                id: 'bound-id',
                projectId: 'local-p',
                folderId: 'f1',
                workspace: { mode: 'existing', path: '/wt/a' },
                doc: text('Original') as import('@clowdy/protocol').SyncedComposerDoc,
                files: [],
                attachments: [],
                revision: 1,
                updatedAt: 100,
            },
            'local',
            'local'
        );
        // User edits locally while offline before closing.
        const offline = new NewChatDrafts('ui-p', storage);
        offline.updateDoc('bound-id', text('New unsent message'));
        offline.dispose();
        firstSession.dispose();

        const reloaded = new NewChatDrafts('ui-p', storage, {
            localDaemonId: 'local',
            resolveTarget: () => ({
                daemonId: 'local',
                projectId: 'local-p',
                transport: { upsertNewChatDraft } as unknown as Transport,
            }),
        });
        reloaded.setLifecycleHooks({ onRekeyed: (oldId, newId) => rekeyed.push([oldId, newId]) });
        reloaded.reconcileRemoteSnapshot('local', 'local-p', []);

        await vi.waitFor(() => expect(syncedIds).toHaveLength(1));
        const nextId = syncedIds[0]!;
        expect(nextId).not.toBe('bound-id');
        expect(rekeyed).toEqual([['bound-id', nextId]]);
        expect(reloaded.get('bound-id')).toBeUndefined();
        expect(reloaded.get(nextId)).toMatchObject({
            id: nextId,
            folderId: 'f1',
            workspace: { mode: 'existing', path: '/wt/a' },
            doc: text('New unsent message'),
        });
        reloaded.dispose();
    });

    it('preserves offline local edits when the same draft still exists in the initial snapshot after reload', async () => {
        const storage = memory();
        const pushed: Array<{ id: string; doc: unknown }> = [];
        const upsertNewChatDraft = vi.fn<NonNullable<Transport['upsertNewChatDraft']>>(
            async (projectId, draftId, body) => {
                pushed.push({ id: draftId, doc: body.doc });
                return { ...body, id: draftId, projectId, revision: 2, updatedAt: 200 };
            }
        );

        const firstSession = new NewChatDrafts('ui-p', storage, {
            localDaemonId: 'local',
            resolveTarget: () => ({
                daemonId: 'local',
                projectId: 'local-p',
                transport: { upsertNewChatDraft } as unknown as Transport,
            }),
        });
        firstSession.applyRemoteDraft(
            {
                id: 'shared-draft',
                projectId: 'local-p',
                folderId: null,
                workspace: null,
                doc: text('Older remote text') as import('@clowdy/protocol').SyncedComposerDoc,
                files: [],
                attachments: [],
                revision: 1,
                updatedAt: 100,
            },
            'local',
            'local'
        );
        firstSession.dispose();

        // User edits locally while offline before reloading.
        const offline = new NewChatDrafts('ui-p', storage);
        offline.updateDoc('shared-draft', text('Newer offline edit'));
        offline.dispose();

        const reloaded = new NewChatDrafts('ui-p', storage, {
            localDaemonId: 'local',
            resolveTarget: () => ({
                daemonId: 'local',
                projectId: 'local-p',
                transport: { upsertNewChatDraft } as unknown as Transport,
            }),
        });
        reloaded.reconcileRemoteSnapshot('local', 'local-p', [
            {
                id: 'shared-draft',
                projectId: 'local-p',
                folderId: null,
                workspace: null,
                doc: text('Older remote text') as import('@clowdy/protocol').SyncedComposerDoc,
                files: [],
                attachments: [],
                revision: 1,
                updatedAt: 100,
            },
        ]);

        expect(reloaded.get('shared-draft')?.doc).toEqual(text('Newer offline edit'));
        await vi.waitFor(() => expect(pushed).toEqual([{ id: 'shared-draft', doc: text('Newer offline edit') }]));
        expect(reloaded.get('shared-draft')?.unsyncedLocalEdit).toBeUndefined();
        reloaded.dispose();
    });

    it('keeps a draft when a delayed remote delete arrives during an in-flight upsert that succeeds', async () => {
        const saved = Promise.withResolvers<void>();
        const remoteDeleted: string[] = [];
        const upsertNewChatDraft = vi.fn<NonNullable<Transport['upsertNewChatDraft']>>(
            async (projectId, draftId, body) => {
                await saved.promise;
                return { ...body, id: draftId, projectId, revision: 1, updatedAt: 100 };
            }
        );
        const drafts = new NewChatDrafts('ui-p', memory(), {
            localDaemonId: 'local',
            resolveTarget: () => ({
                daemonId: 'local',
                projectId: 'local-p',
                transport: { upsertNewChatDraft } as unknown as Transport,
            }),
        });
        drafts.setLifecycleHooks({ onRemoteDeleted: id => remoteDeleted.push(id) });
        const created = drafts.createWithDoc(null, null, text('Draft in flight'), 'local');

        expect(drafts.applyRemoteDelete(created.id, 'local', 'local-p')).toBe(false);
        saved.resolve();
        await vi.waitFor(() => expect(drafts.get(created.id)?.synced).toBe(true));
        expect(drafts.get(created.id)?.doc).toEqual(text('Draft in flight'));
        expect(remoteDeleted).toEqual([]);
        drafts.dispose();
    });

    it('deletes the draft when a remote delete arrives during an in-flight upsert and the daemon snapshot confirms it is gone', async () => {
        const saved = Promise.withResolvers<void>();
        const remoteDeleted: string[] = [];
        const upsertNewChatDraft = vi.fn<NonNullable<Transport['upsertNewChatDraft']>>(
            async (projectId, draftId, body) => {
                await saved.promise;
                return { ...body, id: draftId, projectId, revision: 2, updatedAt: 200 };
            }
        );
        const getProjectSnapshot = vi.fn(async () => ({ newChatDrafts: [] }));
        const drafts = new NewChatDrafts('ui-p', memory(), {
            localDaemonId: 'local',
            resolveTarget: () => ({
                daemonId: 'local',
                projectId: 'local-p',
                transport: { upsertNewChatDraft, getProjectSnapshot } as unknown as Transport,
            }),
        });
        drafts.setLifecycleHooks({ onRemoteDeleted: id => remoteDeleted.push(id) });
        const created = drafts.createWithDoc(null, null, text('Draft in flight'), 'local');

        expect(drafts.applyRemoteDelete(created.id, 'local', 'local-p')).toBe(false);
        expect(drafts.get(created.id)).toBeDefined();

        saved.resolve();
        await vi.waitFor(() => expect(drafts.get(created.id)).toBeUndefined());
        expect(getProjectSnapshot).toHaveBeenCalledWith('local-p');
        expect(remoteDeleted).toEqual([created.id]);
        drafts.dispose();
    });

    it('keeps a recreated rev-1 draft when a same-millisecond delete happened before our upsert committed', async () => {
        const saved = Promise.withResolvers<void>();
        const remoteDeleted: string[] = [];
        let createdId = '';
        const upsertNewChatDraft = vi.fn<NonNullable<Transport['upsertNewChatDraft']>>(
            async (projectId, draftId, body) => {
                await saved.promise;
                return { ...body, id: draftId, projectId, revision: 1, updatedAt: 100 };
            }
        );
        const getProjectSnapshot = vi.fn(async () => ({
            newChatDrafts: [
                {
                    id: createdId,
                    projectId: 'local-p',
                    folderId: null,
                    workspace: null,
                    doc: text('Recreated draft'),
                    files: [],
                    attachments: [],
                    revision: 1,
                    updatedAt: 100,
                },
            ],
        }));
        const drafts = new NewChatDrafts('ui-p', memory(), {
            localDaemonId: 'local',
            resolveTarget: () => ({
                daemonId: 'local',
                projectId: 'local-p',
                transport: { upsertNewChatDraft, getProjectSnapshot } as unknown as Transport,
            }),
        });
        drafts.setLifecycleHooks({ onRemoteDeleted: id => remoteDeleted.push(id) });
        const created = drafts.createWithDoc(null, null, text('Recreated draft'), 'local');
        createdId = created.id;

        // Another client upserts rev 1 and deletes it in the exact same millisecond before our upsert recreates rev 1.
        expect(
            drafts.applyRemoteDraft(
                {
                    id: created.id,
                    projectId: 'local-p',
                    folderId: null,
                    workspace: null,
                    doc: text('Other client') as import('@clowdy/protocol').SyncedComposerDoc,
                    files: [],
                    attachments: [],
                    revision: 1,
                    updatedAt: 100,
                },
                'local',
                'local'
            )
        ).toBe(false);
        expect(drafts.applyRemoteDelete(created.id, 'local', 'local-p')).toBe(false);

        saved.resolve();
        await vi.waitFor(() => expect(getProjectSnapshot).toHaveBeenCalledOnce());
        expect(drafts.get(created.id)?.doc).toEqual(text('Recreated draft'));
        expect(remoteDeleted).toEqual([]);
        drafts.dispose();
    });
});
