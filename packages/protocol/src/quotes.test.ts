import { describe, expect, it } from 'vitest';

import { commandSchema } from './commands';
import {
    formatQuotesPrompt,
    MAX_MESSAGE_QUOTES,
    MAX_MESSAGE_QUOTES_TOTAL_CHARS,
    MAX_QUOTE_CHARS,
    type QuoteReference,
    quoteDisplayLabel,
    quoteReferenceSchema,
    quoteReferencesSchema,
    replaceQuoteTokens,
} from './quotes';

const terminalQuote: QuoteReference = {
    id: 'qt_1',
    kind: 'terminal',
    label: 'zsh',
    terminalId: 'trm_1',
    path: '/Users/dev/Library/Application Support/Clowdy Dev/daemon/terminals/prj_1/trm_1.log',
    from: 548,
    to: 552,
    text: 'error: Module not found',
};

const fileQuote: QuoteReference = {
    id: 'qt_2',
    kind: 'file',
    path: 'src/app/Composer.tsx',
    from: 10,
    to: 10,
    text: 'const x = 1;',
};

describe('quoteReferenceSchema', () => {
    it('accepts valid terminal and file quotes and rejects invalid line order or ids', () => {
        expect(quoteReferenceSchema.safeParse(terminalQuote).success).toBe(true);
        expect(quoteReferenceSchema.safeParse(fileQuote).success).toBe(true);
        expect(
            quoteReferenceSchema.safeParse({ ...terminalQuote, path: undefined, terminalId: undefined }).success
        ).toBe(true);
        expect(quoteReferenceSchema.safeParse({ ...fileQuote, from: 20, to: 10 }).success).toBe(false);
        expect(quoteReferenceSchema.safeParse({ ...fileQuote, to: 12, originalTo: 11 }).success).toBe(false);
        expect(quoteReferenceSchema.safeParse({ ...fileQuote, id: 'bad id!' }).success).toBe(false);
        expect(quoteReferenceSchema.safeParse({ ...fileQuote, text: '' }).success).toBe(false);
        expect(quoteReferenceSchema.safeParse({ ...fileQuote, path: 'src/a.ts\nInjected' }).success).toBe(false);
        expect(quoteReferenceSchema.safeParse({ ...terminalQuote, label: 'zsh\r\n' }).success).toBe(false);
    });

    it('rejects combined quote text exceeding MAX_MESSAGE_QUOTES_TOTAL_CHARS', () => {
        const big = 'x'.repeat(MAX_QUOTE_CHARS);
        const count = Math.floor(MAX_MESSAGE_QUOTES_TOTAL_CHARS / MAX_QUOTE_CHARS);
        const okQuotes = Array.from({ length: count }, (_, i) => ({ ...fileQuote, id: `q_${i}`, text: big }));
        const tooBig = [...okQuotes, { ...fileQuote, id: 'q_extra', text: 'y' }];
        expect(quoteReferencesSchema.safeParse(okQuotes).success).toBe(true);
        expect(quoteReferencesSchema.safeParse(tooBig).success).toBe(false);
    });

    it('accepts quotes on chat.send and chat.edit up to MAX_MESSAGE_QUOTES', () => {
        const send = {
            requestId: 'req-12345678',
            type: 'chat.send' as const,
            chatId: 'cht_1',
            text: 'Check `quote:qt_1`',
            quotes: [terminalQuote, fileQuote],
        };
        expect(commandSchema.safeParse(send).success).toBe(true);
        expect(
            commandSchema.safeParse({
                ...send,
                quotes: Array.from({ length: MAX_MESSAGE_QUOTES + 1 }, (_, i) => ({ ...fileQuote, id: `q_${i}` })),
            }).success
        ).toBe(false);

        const edit = {
            requestId: 'req-12345679',
            type: 'chat.edit' as const,
            chatId: 'cht_1',
            itemId: 'itm_1',
            text: 'Check `quote:qt_2`',
            quotes: [fileQuote],
        };
        expect(commandSchema.safeParse(edit).success).toBe(true);
    });
});

describe('quote formatting helpers', () => {
    it('formats human labels for terminal and file quotes', () => {
        expect(quoteDisplayLabel(terminalQuote)).toBe('zsh (548-552)');
        expect(quoteDisplayLabel({ ...terminalQuote, from: 548, to: 548 })).toBe('zsh (548)');
        expect(quoteDisplayLabel(fileQuote)).toBe('Composer.tsx (10)');
        expect(quoteDisplayLabel({ ...fileQuote, from: 10, to: 15 })).toBe('Composer.tsx (10-15)');
    });

    it('formats agent prompt blocks with safe fences and truncation notice', () => {
        const prompt = formatQuotesPrompt([
            terminalQuote,
            { ...fileQuote, to: 12, originalTo: 50, text: '```ts\nconst x = 1;\n```' },
        ]);

        expect(prompt).toContain(
            '[quote:qt_1] Terminal `zsh` (`/Users/dev/Library/Application Support/Clowdy Dev/daemon/terminals/prj_1/trm_1.log:548-552`):'
        );
        expect(prompt).toContain('```log\nerror: Module not found\n```');
        expect(prompt).toContain('[quote:qt_2] File `src/app/Composer.tsx:10-12`:');
        expect(prompt).toContain('````tsx\n```ts\nconst x = 1;\n```\n````');
        expect(prompt).toContain('… the selection goes on to line 50');
    });

    it('safely wraps labels and paths containing backticks in prompt headers', () => {
        const prompt = formatQuotesPrompt([{ ...terminalQuote, label: 'my`shell', path: '/tmp/`quoted`/trm.log' }]);
        expect(prompt).toContain('[quote:qt_1] Terminal ``my`shell`` (``/tmp/`quoted`/trm.log:548-552``):');
    });

    it('replaces known inline quote tokens with their display labels', () => {
        expect(
            replaceQuoteTokens('See `quote:qt_1` and `quote:qt_2` and `quote:missing`', [terminalQuote, fileQuote])
        ).toBe('See zsh (548-552) and Composer.tsx (10) and `quote:missing`');
    });
});
