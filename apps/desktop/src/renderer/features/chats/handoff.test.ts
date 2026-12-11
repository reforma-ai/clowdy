// @vitest-environment happy-dom
import { createHash } from 'node:crypto';
import { docMentions, plainTextToDoc } from '@clowdy/components/RichInput';
import { toast } from '@clowdy/components/Toast';
import { MAX_ATTACHMENTS_PER_MESSAGE } from '@clowdy/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_PROJECT_ID, type FixtureData } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore } from '../../stores';
import { draftOf, messageOf, newChatDraftKey, saveDraft } from './composerDrafts';
import { type DraftFile, filesOf, setFiles } from './composerFiles';
import { startHandoff } from './handoff';

import type { Chat, StreamItem, StreamItemBody } from '@clowdy/protocol';
import type { KeyValueStorage } from '../../stores/storage';

vi.mock('@clowdy/components/Toast', () => ({
    toast: { error: vi.fn(), warning: vi.fn(), success: vi.fn(), info: vi.fn(), show: vi.fn() },
}));

const items = (...bodies: StreamItemBody[]): StreamItem[] =>
    bodies.map((body, index) => ({ id: `i-${index + 1}`, runId: 'r-orch-1', seq: index + 1, at: 0, body }));
const memoryStorage = (): KeyValueStorage => {
    const data: Record<string, string> = {};
    return { getItem: key => data[key] ?? null, setItem: (key, value) => void (data[key] = value) };
};
const held = (name: string): DraftFile => ({ key: name, name, mediaType: 'text/plain', size: 1, status: 'ready' });

// The daemon hashes stored message items newest first, excluding tools and notes.
const expectedCheckpoint = (list: StreamItem[]) => {
    const hash = createHash('sha256');
    for (const item of [...list].sort((a, b) => b.seq - a.seq)) {
        if (item.body.kind === 'user' || item.body.kind === 'assistant' || item.body.kind === 'question')
            hash.update(`${JSON.stringify([item.id, item.seq, item.at, item.body])}\n`);
    }
    return hash.digest('hex');
};

describe('startHandoff', () => {
    let data: FixtureData;
    let transport: FixtureTransport;
    let root: RootStore;
    let key: string;
    const ui = () => root.ui.forProject(FIXTURE_PROJECT_ID);
    const chatOf = (id: string) => root.selectedProject!.chats.get(id)!;
    const handOff = (chat: Chat, options: { itemId?: string; engine?: string; stillOpen?: () => boolean } = {}) =>
        startHandoff({
            root,
            ui: ui(),
            chat,
            run: root.selectedProject!.runs.get(chat.orchestratorRunId ?? ''),
            ...options,
        });

    beforeEach(async () => {
        vi.mocked(toast.error).mockClear();
        data = createFixtureData();
        transport = new FixtureTransport({ data });
        root = new RootStore(transport, { storage: memoryStorage() });
        await root.load();
        await root.refreshAgents();
        const draft = ui().newChatDrafts.createOrOpen(null, null);
        key = `${newChatDraftKey(FIXTURE_PROJECT_ID)}:${draft.id}`;
    });
    afterEach(() => {
        root.dispose();
        setFiles(key, []);
    });

    it('merges a real chat mention and bounded instructions into a full draft without sending or uploading', async () => {
        const list = items(
            { kind: 'user', text: 'Earlier request' },
            { kind: 'assistant', text: 'Answer', done: true }
        );
        data.items['r-orch-1'] = list;
        Object.assign(transport, { getHistory: async () => ({ items: list.slice(-1), before: 2 }) });
        saveDraft(key, plainTextToDoc('Keep these words'));
        const draft = ui().newChatDrafts.findPlace(null, null)!;
        ui().newChatDrafts.updateDoc(draft.id, draftOf(key));
        const files = Array.from({ length: MAX_ATTACHMENTS_PER_MESSAGE }, (_, index) => held(`file-${index}.txt`));
        setFiles(key, files);
        const command = vi.spyOn(root, 'command');

        expect(await handOff(chatOf('c-1'))).toBe(true);
        const doc = draftOf(key);
        const text = messageOf(doc);
        expect(text).toContain('Keep these words');
        expect(text).toContain('`chat:c-1`');
        expect(docMentions(doc)[0]?.data).toMatchObject({ through: 'i-2', checkpoint: expectedCheckpoint(list) });
        expect(text).not.toContain('Earlier request');
        expect(doc.content?.flatMap(block => block.content ?? [])).toContainEqual(
            expect.objectContaining({
                type: 'composerMention',
                attrs: expect.objectContaining({ kind: 'chat', data: expect.objectContaining({ chatId: 'c-1' }) }),
            })
        );
        expect(filesOf(key)).toEqual(files);
        expect(ui().pendingFiles).toEqual([]);
        expect(command).not.toHaveBeenCalled();
    });

    it('bounds an answer to its inclusive item and hashes all relevant earlier items including decisions', async () => {
        const list = items(
            ...Array.from(
                { length: 55 },
                (_, index): StreamItemBody => ({ kind: 'user', text: `Unicode 🐱 номер ${index}` })
            ),
            {
                kind: 'question',
                questionId: 'q',
                title: 'Choose?',
                options: [{ id: 'a', label: 'Да', consequence: '✓' }],
                answer: 'Да',
            },
            { kind: 'assistant', text: 'Selected answer', done: true },
            { kind: 'assistant', text: 'Later secret', done: true }
        );
        data.items['r-orch-1'] = list;
        expect(await handOff(chatOf('c-1'), { itemId: 'i-57', engine: 'codex' })).toBe(true);
        const text = messageOf(draftOf(key));
        expect(docMentions(draftOf(key))[0]?.data).toMatchObject({
            through: 'i-57',
            checkpoint: expectedCheckpoint(list.slice(0, 57)),
        });
        expect(text).not.toContain('Later secret');
        expect(ui().draftEngine).toBe('codex');
    });

    it('preserves the folder, worktree and source agent choices', async () => {
        const workspace = {
            id: 'wks_a',
            folderId: 'fld_car_rental',
            path: '/tmp/worktree',
            branch: 'test',
            managed: true,
            ready: true,
        };
        const chat = { ...chatOf('c-1'), folderId: workspace.folderId, workspace, effort: 'high' };
        expect(await handOff(chat)).toBe(true);
        expect([ui().draftFolderId, ui().draftWorkspace, ui().draftEngine]).toEqual([
            'fld_car_rental',
            { mode: 'existing', path: workspace.path },
            'claude',
        ]);
        expect(ui().newChatDrafts.get(ui().draftId!)?.model).toBe(chat.model);
        expect(ui().newChatDrafts.get(ui().draftId!)?.effort).toBe('high');
    });

    it('leaves both drafts alone when their destinations collide', async () => {
        const original = ui().newChatDrafts.findPlace(null, null)!;
        const other = ui().newChatDrafts.createOrOpen('other', null);
        ui().newChatDrafts.updatePlace(other.id, null, null);
        expect(await handOff(chatOf('c-1'))).toBe(false);
        expect(ui().newChatDrafts.get(original.id)?.doc).toEqual(original.doc);
        expect(ui().newChatDrafts.get(other.id)?.doc).toEqual(other.doc);
        expect(ui().draft).toBe(false);
    });

    it('keeps an interrupted first send intact and does not open the destination', async () => {
        const draft = ui().newChatDrafts.findPlace(null, null)!;
        const original = plainTextToDoc('Unsent words');
        ui().newChatDrafts.updateDoc(draft.id, original);
        ui().newChatDrafts.updateOperation(draft.id, undefined, chatOf('c-2'));

        expect(await handOff(chatOf('c-1'))).toBe(false);
        expect(ui().newChatDrafts.get(draft.id)?.doc).toEqual(original);
        expect(ui().newChatDrafts.get(draft.id)?.createdChat?.id).toBe('c-2');
        expect(ui().draft).toBe(false);
    });

    it('retains files waiting for the destination composer to open', async () => {
        const pending = new File(['hello'], 'pending.txt', { type: 'text/plain' });
        ui().openDraft([pending]);

        expect(await handOff(chatOf('c-1'))).toBe(true);
        expect(ui().pendingFiles).toEqual([pending]);
    });

    it('does not change the draft when the selected answer is missing', async () => {
        expect(await handOff(chatOf('c-1'), { itemId: 'missing' })).toBe(false);
        expect(ui().draft).toBe(false);
        expect(messageOf(draftOf(key))).toBe('');
        expect(toast.error).toHaveBeenCalled();
    });

    it('leaves the draft untouched if loading fails or the user leaves', async () => {
        vi.spyOn(transport, 'getItems').mockRejectedValueOnce(new Error('offline'));
        expect(await handOff(chatOf('c-1'))).toBe(false);
        expect(await handOff(chatOf('c-1'), { stillOpen: () => false })).toBe(false);
        expect(ui().draft).toBe(false);
        expect(messageOf(draftOf(key))).toBe('');
    });

    it('does not duplicate an unchanged handoff on a repeated action', async () => {
        expect(await handOff(chatOf('c-1'))).toBe(true);
        const first = messageOf(draftOf(key));
        expect(await handOff(chatOf('c-1'))).toBe(true);
        expect(messageOf(draftOf(key))).toBe(first);
    });

    it('adds a real mention when the draft contains the same handoff as plain text', async () => {
        expect(await handOff(chatOf('c-1'))).toBe(true);
        const plain = messageOf(draftOf(key));
        const draft = ui().newChatDrafts.findPlace(null, null)!;
        ui().newChatDrafts.updateDoc(draft.id, plainTextToDoc(plain));

        expect(await handOff(chatOf('c-1'))).toBe(true);
        const doc = draftOf(key);
        expect(messageOf(doc)).toContain(plain);
        expect(doc.content?.flatMap(block => block.content ?? [])).toContainEqual(
            expect.objectContaining({
                type: 'composerMention',
                attrs: expect.objectContaining({ kind: 'chat', data: expect.objectContaining({ chatId: 'c-1' }) }),
            })
        );
    });
});
