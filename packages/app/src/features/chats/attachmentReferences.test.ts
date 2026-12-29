import { docMentions } from '@clowdy/components/RichInput';
import { describe, expect, it } from 'vitest';

import {
    attachmentReferenceLabel,
    distinguishAttachmentLabels,
    restoreAttachmentReferences,
    sentAttachmentDoc,
    sentAttachmentMessage,
} from './attachmentReferences';
import { docOfMessage, messageOf } from './composerDrafts';

import type { DraftFile } from './composerFiles';

const first = { id: 'att_first', name: 'same.png', mediaType: 'image/png', size: 1 };
const second = { id: 'att_second', name: 'same.png', mediaType: 'image/png', size: 2 };
const files: DraftFile[] = [
    { key: 'key_second', ...second, status: 'ready', attachment: second },
    { key: 'key_first', ...first, status: 'ready', attachment: first },
];

describe('attachment references', () => {
    it('numbers references by attachment order even when inserted in reverse order', () => {
        const secondLabel = attachmentReferenceLabel(files[1]!, files, []);
        expect(secondLabel).toBe('Image 2');
        const doc = restoreAttachmentReferences(docOfMessage('`attachment:key_first:Image 2`'), [
            { ...first, id: 'key_first' },
        ]);
        expect(attachmentReferenceLabel(files[0]!, files, docMentions(doc))).toBe('Image 1');
        expect(attachmentReferenceLabel(files[1]!, files, docMentions(doc))).toBe('Image 2');
    });

    it('keeps existing labels unique after attachments are reordered', () => {
        const doc = restoreAttachmentReferences(docOfMessage('`attachment:key_first:Image 1`'), [
            { ...first, id: 'key_first' },
        ]);
        expect(attachmentReferenceLabel(files[0]!, files, docMentions(doc))).toBe('Image 2');
    });

    it('resolves the draft key rather than attachment order or duplicate name', () => {
        expect(
            sentAttachmentMessage(
                restoreAttachmentReferences(docOfMessage('See `attachment:key_first:Image 1`'), [
                    { ...first, id: 'key_first' },
                ]),
                files
            )
        ).toBe('See `attachment:att_first:Image 1`');
    });

    it('does not resolve a missing file to another attachment', () => {
        expect(
            sentAttachmentMessage(
                restoreAttachmentReferences(docOfMessage('See `attachment:missing:Image 1`'), [
                    { ...first, id: 'missing' },
                ]),
                files
            )
        ).toBe('See [Image 1 unavailable]');
    });

    it('keeps literal code unchanged when preparing a message', () => {
        expect(sentAttachmentMessage(docOfMessage('`attachment:missing:Image 1`'), files)).toBe(
            '`attachment:missing:Image 1`'
        );
    });

    it('uses sent identities in the saved document for a handoff', () => {
        const doc = restoreAttachmentReferences(docOfMessage('See `attachment:key_first:Image 1`'), [
            { ...first, id: 'key_first' },
        ]);
        expect(messageOf(sentAttachmentDoc(doc, files))).toBe('See `attachment:att_first:Image 1`');
    });

    it('keeps references distinct when messages with the same label are combined', () => {
        const text = '`attachment:att_first:Image 1` and `attachment:att_second:Image 1`';
        const doc = distinguishAttachmentLabels(restoreAttachmentReferences(docOfMessage(text), [first, second]));
        expect(docMentions(doc).map(({ id, label }) => ({ id, label }))).toEqual([
            { id: 'att_first', label: 'Image 1' },
            { id: 'att_second', label: 'Image 2' },
        ]);
    });

    it('leaves reference examples inside fenced code as text when editing', () => {
        const text = '```md\n`attachment:att_first:Image 1`\n```';
        const doc = restoreAttachmentReferences(docOfMessage(text), [first]);
        expect(docMentions(doc)).toEqual([]);
    });

    it('restores only attachments belonging to the message for editing', () => {
        const doc = restoreAttachmentReferences(
            docOfMessage('See `attachment:att_first:Image 1` and `attachment:other:Image 2`'),
            [first]
        );
        expect(docMentions(doc)).toMatchObject([{ id: 'att_first', kind: 'attachment', label: 'Image 1' }]);
        expect(messageOf(doc)).toBe('See `attachment:att_first:Image 1` and `attachment:other:Image 2`');
    });

    it('restores adjacent backticked references separated without spaces', () => {
        const doc = restoreAttachmentReferences(
            docOfMessage(
                'Look `attachment:att_first:Image 1``attachment:att_second:Image 2``attachment:other:Image 3`'
            ),
            [first, second]
        );
        expect(docMentions(doc)).toMatchObject([
            { id: 'att_first', kind: 'attachment', label: 'Image 1' },
            { id: 'att_second', kind: 'attachment', label: 'Image 2' },
        ]);
        expect(messageOf(doc)).toBe(
            'Look `attachment:att_first:Image 1` `attachment:att_second:Image 2` `attachment:other:Image 3`'
        );
    });

    it('leaves references inside multi-backtick inline code spans untouched on edit', () => {
        const doc = restoreAttachmentReferences(
            docOfMessage(
                'Keep `` `attachment:att_first:Image 1` `` and ``` `attachment:att_first:Image 1``attachment:att_second:Image 2` ```'
            ),
            [first, second]
        );
        expect(docMentions(doc)).toEqual([]);
    });

    it('restores chat mentions when the referenced chat is known and leaves unknown or blank ones as text', () => {
        const chats = new Map([
            ['cht_1', { id: 'cht_1', title: 'Onboarding' }],
            ['cht_blank', { id: 'cht_blank', title: '   ' }],
        ]);
        const doc = restoreAttachmentReferences(
            docOfMessage('`cht_1` - working alongside `cht_missing` and `cht_blank`'),
            [],
            [],
            id => chats.get(id)
        );
        expect(docMentions(doc)).toMatchObject([
            { id: 'chat:cht_1', kind: 'chat', label: 'Onboarding', data: { chatId: 'cht_1', title: 'Onboarding' } },
        ]);
        expect(messageOf(doc)).toBe('`cht_1` - working alongside `cht_missing` and `cht_blank`');
    });

    it('restores known quote references as quote chips and leaves unknown ones as text', () => {
        const quote = {
            id: 'qt_1',
            kind: 'terminal' as const,
            label: 'zsh',
            terminalId: 'trm_1',
            from: 548,
            to: 552,
            text: 'error: Module not found',
        };
        const doc = restoreAttachmentReferences(
            docOfMessage('Check `quote:qt_1` and `quote:missing`'),
            [],
            [],
            undefined,
            [quote]
        );
        expect(docMentions(doc)).toMatchObject([{ id: 'quote:qt_1', kind: 'quote', label: 'zsh (548-552)' }]);
        expect(messageOf(doc)).toBe('Check `quote:qt_1` and `quote:missing`');
    });
});
