import { describe, expect, test } from 'bun:test';

import { prefaceOf } from '../src/engine/acp/conversation';
import { conversationRecord } from '../src/runs/history';
import { FIRST_MESSAGE_START, firstMessage, startsLikeFirstMessage, withoutEntryLine } from '../src/runs/prompts';

import type { StreamItem, StreamItemBody } from '@clowdy/protocol';

const ENTRY = '<clowdy-instruction>Follow clowdy:orchestrate.</clowdy-instruction>';
const LEGACY_ENTRY = 'Follow clowdy:orchestrate.';

describe('the entry line of a first message', () => {
    test('is in a tag of its own, and the content follows untagged', () => {
        expect(firstMessage('Fix the login redirect')).toBe(`${ENTRY}\n\nFix the login redirect`);
        expect(firstMessage('Fix the login redirect').startsWith(FIRST_MESSAGE_START)).toBe(true);
    });

    test('is recognised and taken off in the tagged form and in the one before it', () => {
        for (const entry of [ENTRY, LEGACY_ENTRY]) {
            expect(startsLikeFirstMessage(`${entry}\n\nAdd dark mode`)).toBe(true);
            expect(withoutEntryLine(`${entry}\n\nAdd dark mode`)).toBe('Add dark mode');
            expect(withoutEntryLine(`${entry}`)).toBe('');
        }

        // A message that only mentions it, or is another tag, is the person's.
        expect(startsLikeFirstMessage('Please follow clowdy:orchestrate. here')).toBe(false);
        expect(withoutEntryLine('Add dark mode')).toBe('Add dark mode');
        expect(withoutEntryLine(`Say ${LEGACY_ENTRY} to me`)).toBe(`Say ${LEGACY_ENTRY} to me`);
        expect(withoutEntryLine('<clowdy-instruction>Something else</clowdy-instruction>\n\nx')).toBe(
            '<clowdy-instruction>Something else</clowdy-instruction>\n\nx'
        );
    });
});

describe('what goes in front of the first message for an agent without a system prompt channel', () => {
    test('is the system prompt in a tag of its own, and the record of the conversation in another', () => {
        expect(
            prefaceOf({ systemPrompt: 'You are the orchestrator.', supportsSystemPrompt: false, resumed: false })
        ).toBe('<clowdy-system-instruction>\nYou are the orchestrator.\n</clowdy-system-instruction>\n\n');
        expect(
            prefaceOf({
                systemPrompt: 'You are the orchestrator.',
                supportsSystemPrompt: false,
                resumed: false,
                record: 'The conversation so far',
            })
        ).toBe(
            '<clowdy-system-instruction>\nYou are the orchestrator.\n</clowdy-system-instruction>\n\n<clowdy-conversation-record>\nThe conversation so far\n</clowdy-conversation-record>\n\n'
        );
        expect(prefaceOf({ supportsSystemPrompt: false, resumed: false, record: 'Earlier' })).toBe(
            '<clowdy-conversation-record>\nEarlier\n</clowdy-conversation-record>\n\n'
        );
    });

    test('has no system prompt for an agent that takes one in the session request, or a conversation it has seen', () => {
        expect(prefaceOf({ systemPrompt: 'Prompt', supportsSystemPrompt: true, resumed: false })).toBe('');
        expect(prefaceOf({ systemPrompt: 'Prompt', supportsSystemPrompt: false, resumed: true })).toBe('');
        expect(prefaceOf({ supportsSystemPrompt: false, resumed: false })).toBe('');
    });
});

describe('the record of a conversation, whichever form its first message was stored in', () => {
    const stream = (...bodies: StreamItemBody[]): StreamItem[] =>
        bodies.map((body, index) => ({ id: `itm_${index}`, runId: 'run_1', seq: index + 1, at: index, body }));
    const inside = (record: string | undefined) =>
        record!.split('<earlier_conversation>\n')[1]!.split('\n</earlier_conversation>')[0]!;

    test('leaves out the message this turn sends, with the entry line in the tag or bare, and tells what the person said', () => {
        const items = stream(
            { kind: 'user', text: 'Add a footer' },
            { kind: 'assistant', text: 'Done.', done: true },
            { kind: 'user', text: 'Also dark mode' }
        );

        for (const entry of [ENTRY, LEGACY_ENTRY]) {
            expect(inside(conversationRecord(items, [`${entry}\n\nAlso dark mode`]))).toBe(
                'User: Add a footer\nYou: Done.'
            );
        }

        // The stored message is the person's own words, never the entry line: old chats and new read the same.
        expect(inside(conversationRecord(items, []))).toBe('User: Add a footer\nYou: Done.\nUser: Also dark mode');
    });
});
