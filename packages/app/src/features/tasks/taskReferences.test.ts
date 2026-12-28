import { describe, expect, it } from 'vitest';

import {
    isFolderReference,
    linkView,
    referenceDirectory,
    referenceName,
    relativeOf,
    sameReference,
    withoutReference,
} from './taskReferences';

const price = { folderId: 'fld_a', path: 'src/booking/price.ts' };
const docs = { folderId: 'fld_a', path: 'docs/guides/' };

describe('what a reference says of itself', () => {
    it('is a folder when the path ends with a slash, and has the path the tree uses without it', () => {
        expect(isFolderReference(docs)).toBe(true);
        expect(isFolderReference(price)).toBe(false);
        expect(relativeOf(docs)).toBe('docs/guides');
        expect(relativeOf(price)).toBe(price.path);
    });

    it('has a name and the folders above it, a folder too', () => {
        expect(referenceName(price)).toBe('price.ts');
        expect(referenceDirectory(price)).toBe('src/booking/');
        expect(referenceName(docs)).toBe('guides');
        expect(referenceDirectory(docs)).toBe('docs/');
        expect(referenceName({ folderId: 'fld_a', path: 'README.md' })).toBe('README.md');
        expect(referenceDirectory({ folderId: 'fld_a', path: 'README.md' })).toBe('');
        expect(referenceDirectory({ folderId: 'fld_a', path: 'src/' })).toBe('');
    });
});

describe('what a link says', () => {
    const view = (url: string, title?: string, requestTitle?: string) =>
        linkView({ kind: 'url', url, title }, requestTitle);

    it('is a pull request by its address, named by its repository and number', () => {
        for (const [url, name] of [
            ['https://github.com/acme/app/pull/12/files', 'acme/app #12'],
            ['https://gitlab.com/acme/team/app/-/merge_requests/3', 'acme/team/app !3'],
            ['https://bitbucket.org/acme/app/pull-requests/4', 'acme/app #4'],
            ['https://dev.azure.com/acme/web/_git/app/pullrequest/5', 'acme/web/_git/app #5'],
        ] as const)
            expect(view(url)).toEqual({ href: url, isPullRequest: true, name, description: new URL(url).host });
    });

    it('puts its title first, and where it leads after it', () => {
        expect(view('https://github.com/acme/app/pull/12', 'Fix')).toMatchObject({
            name: '#12 Fix',
            description: 'acme/app (github.com)',
        });
        expect(view('https://evil.example/acme/app/pull/12', 'Fix')).toMatchObject({
            name: '#12 Fix',
            description: 'acme/app (evil.example)',
        });
        expect(view('https://gitlab.com/acme/app/-/merge_requests/3', 'Fix', 'fix: round prices').name).toBe(
            '!3 fix: round prices'
        );
        expect(view('https://www.example.com/docs/', 'Docs')).toMatchObject({
            isPullRequest: false,
            name: 'Docs',
            description: 'example.com/docs',
        });
        expect(view('https://example.com/a?b=1')).toMatchObject({ name: 'example.com/a?b=1', description: undefined });
        expect(view('https://github.com/acme/app/pulls').isPullRequest).toBe(false);
    });

    it('has no address to open when it is not safe', () => {
        expect(view('javascript:alert(1)').href).toBeUndefined();
        expect(view('https://me:secret@example.com/').href).toBeUndefined();
    });
});

describe('the list of references', () => {
    it('is the same reference by its folder and path, and a file and a folder of one name are two', () => {
        expect(sameReference(price, { ...price })).toBe(true);
        expect(sameReference(price, { ...price, folderId: 'fld_b' })).toBe(false);
        expect(sameReference({ folderId: 'fld_a', path: 'docs' }, { folderId: 'fld_a', path: 'docs/' })).toBe(false);
        expect(
            sameReference({ kind: 'url', url: 'https://a.b/' }, { kind: 'url', url: 'https://a.b/', title: 'A' })
        ).toBe(true);
        expect(sameReference({ kind: 'url', url: 'https://a.b/' }, price)).toBe(false);
    });

    it('gives the list without a reference, and the same list for one it does not have', () => {
        expect(withoutReference([price, docs], price)).toEqual([docs]);
        expect(withoutReference([price], docs)).toEqual([price]);
        expect(withoutReference([price], price)).toEqual([]);
    });
});
