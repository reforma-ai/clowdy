import { highlightTree } from '@lezer/highlight';
import { assert, describe, expect, it } from 'vitest';

import { codeHighlighter, codeLanguage } from './codeLanguages';

describe('codeLanguage', () => {
    it('should load a language once and return it synchronously after that, for any of its names', async () => {
        const pending = codeLanguage('ts');

        expect(pending).toBeInstanceOf(Promise);

        const support = await pending;

        expect(support).not.toBeNull();
        expect(codeLanguage('TS')).toBe(support);
        expect(codeLanguage('typescript')).toBe(support);
    });

    it('should highlight Less variables and line comments', async () => {
        const support = await codeLanguage('LESS');
        assert(support);

        const source = '@width: 4px;\n.item {\n    // Hover width\n    &:hover { width: @width; }\n}';
        const tokens: string[] = [];

        highlightTree(support.language.parser.parse(source), codeHighlighter, (from, to) => {
            tokens.push(source.slice(from, to));
        });

        expect(tokens.filter(token => token === '@width')).toHaveLength(2);
        expect(tokens).toContain('// Hover width');
    });

    it('should return null for plain text and for names that only exist on objects', () => {
        expect(codeLanguage('')).toBeNull();
        expect(codeLanguage('txt')).toBeNull();
        expect(codeLanguage('constructor')).toBeNull();
    });
});
