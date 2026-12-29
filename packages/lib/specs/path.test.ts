import { describe, expect, it } from 'vitest';

import { extractExtension, getLanguageFromPath, isKnownFileExtension, resolveRelativeImport } from '../src/path';

describe('resolveRelativeImport', () => {
    it('resolves ./ and ../ against the usage file', () => {
        expect(resolveRelativeImport('src/App.tsx', './components/Card')).toBe('src/components/Card');
        expect(resolveRelativeImport('src/pages/Home.tsx', '../components/Button')).toBe('src/components/Button');
    });
});

describe('extractExtension', () => {
    it('should read the last dotted suffix', () => {
        expect(extractExtension('App.tsx')).toBe('tsx');
        expect(extractExtension('src/app/page.tsx')).toBe('tsx');
        expect(extractExtension('https://cdn.example.com/a/b/icon.SVG?v=1')).toBe('svg');
    });

    it('should ignore editor cursor suffixes on chip labels', () => {
        // `page.tsx:14` otherwise parses as URL protocol `page.tsx:` + path `14`.
        expect(extractExtension('page.tsx:14')).toBe('tsx');
        expect(extractExtension('app/page.tsx:14')).toBe('tsx');
        expect(extractExtension('App.tsx:12:1-20:5')).toBe('tsx');
    });
});

describe('isKnownFileExtension', () => {
    it('returns true for mapped extensions', () => {
        expect(isKnownFileExtension('page.tsx')).toBe(true);
        expect(isKnownFileExtension('apps/foo/bar.ts')).toBe(true);
        expect(isKnownFileExtension('foo.bar.ts')).toBe(true);
    });

    it('returns true for image and document extensions', () => {
        expect(isKnownFileExtension('generated/corgi-meadow.png')).toBe(true);
        expect(isKnownFileExtension('/assets/hero.jpg')).toBe(true);
        expect(isKnownFileExtension('docs/guide.pdf')).toBe(true);
    });

    it('returns false for language tags and plain words', () => {
        expect(isKnownFileExtension('typescript')).toBe(false);
        expect(isKnownFileExtension('undefined')).toBe(false);
        expect(isKnownFileExtension('npm run test')).toBe(false);
    });
});

describe('getLanguageFromPath', () => {
    it('maps known extensions', () => {
        expect(getLanguageFromPath('app/page.tsx')).toBe('tsx');
        expect(getLanguageFromPath('data.json')).toBe('json');
        expect(getLanguageFromPath('README.md')).toBe('markdown');
    });

    it('uses last extension segment', () => {
        expect(getLanguageFromPath('foo.bar.ts')).toBe('typescript');
    });

    it('falls back to html for unknown extensions', () => {
        expect(getLanguageFromPath('file.xyz')).toBe('html');
        expect(getLanguageFromPath('noext')).toBe('html');
    });
});
