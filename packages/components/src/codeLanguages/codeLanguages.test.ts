import { highlightTree } from '@lezer/highlight';
import { assert, describe, expect, it } from 'vitest';

import { codeHighlighter, codeLanguage, fileCodeLanguage } from './codeLanguages';

describe('codeLanguage', () => {
    it('should load a language once and return it synchronously after that, for any of its names', async () => {
        const pending = codeLanguage('ts');

        expect(pending).toBeInstanceOf(Promise);
        expect(fileCodeLanguage('main.CTS')).toBe(pending);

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
        expect(codeLanguage('text')).toBeNull();
        expect(codeLanguage('txt')).toBeNull();
        expect(codeLanguage('constructor')).toBeNull();
    });
});

describe('fileCodeLanguage', () => {
    it.each([
        ['build.sh', 'bash', 'if true; then echo "hi"; fi', 'if'],
        ['.bashrc', 'bash', '# shell setup', '# shell setup'],
        ['config.YAML', 'yml', 'jobs:\n  build: true', 'jobs'],
        ['panel.scss', 'scss', '$width: 4px;\n.item { width: $width; }', '$width'],
        ['tool.py', 'python', 'def run():\n    return True', 'def'],
        ['Dockerfile', 'dockerfile', 'FROM alpine\nRUN echo hi', 'FROM'],
        ['Cargo.toml', 'toml', '[package]\nname = "demo"', '[package]'],
    ])('should highlight %s and share its parser with the %s fence', async (filename, fence, source, token) => {
        const support = await fileCodeLanguage(filename);
        assert(support);
        expect(codeLanguage(fence)).toBe(support);

        const tokens: string[] = [];
        highlightTree(support.language.parser.parse(source), codeHighlighter, (from, to) => {
            tokens.push(source.slice(from, to));
        });

        expect(tokens).toContain(token);
    });

    it('should keep JSONC highlighting and open plain text files without a parser', async () => {
        const json = await codeLanguage('json');
        assert(json);
        expect(fileCodeLanguage('settings.JSONC')).toBe(json);
        expect(fileCodeLanguage('notes.txt')).toBeNull();
        expect(fileCodeLanguage('notes.text')).toBeNull();
        expect(fileCodeLanguage('report.unknown')).toBeNull();
    });

    it('should retain HTML parsing for embedded code in SVG and XML', async () => {
        const html = await codeLanguage('html');
        assert(html);
        expect(fileCodeLanguage('logo.SVG')).toBe(html);
        expect(fileCodeLanguage('doc.xml')).toBe(html);
        expect(codeLanguage('svg')).toBe(html);
    });

    it('should match the compound extension of CMake templates', async () => {
        const cmake = await codeLanguage('cmake');
        assert(cmake);
        expect(fileCodeLanguage('toolchain.cmake.in')).toBe(cmake);
    });
});
