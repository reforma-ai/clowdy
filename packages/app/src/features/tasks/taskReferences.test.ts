import { describe, expect, it } from 'vitest';

import {
    isFolderReference,
    referenceDirectory,
    referenceName,
    referenceOf,
    relativeOf,
    sameReference,
    withoutReference,
    withReference,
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

    it('is made of what was picked, a folder keeping one slash at the end of its path', () => {
        expect(referenceOf('fld_a', 'src/booking/price.ts', false)).toEqual(price);
        expect(referenceOf('fld_a', 'docs/guides', true)).toEqual(docs);
        expect(referenceOf('fld_a', 'docs/guides/', true)).toEqual(docs);
    });
});

describe('the list of references', () => {
    it('is the same reference by its folder and path, and a file and a folder of one name are two', () => {
        expect(sameReference(price, { ...price })).toBe(true);
        expect(sameReference(price, { ...price, folderId: 'fld_b' })).toBe(false);
        expect(sameReference({ folderId: 'fld_a', path: 'docs' }, { folderId: 'fld_a', path: 'docs/' })).toBe(false);
    });

    it('takes a new reference at the end, and refuses one it has', () => {
        expect(withReference([], price)).toEqual([price]);
        expect(withReference([price], docs)).toEqual([price, docs]);
        expect(withReference([price, docs], { ...price })).toBeUndefined();
    });

    it('gives the list without a reference, and the same list for one it does not have', () => {
        expect(withoutReference([price, docs], price)).toEqual([docs]);
        expect(withoutReference([price], docs)).toEqual([price]);
        expect(withoutReference([price], price)).toEqual([]);
    });
});
