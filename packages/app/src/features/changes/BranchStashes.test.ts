import { describe, expect, it } from 'vitest';

import { stashFiles } from './BranchStashes';

const header = (a: string, b = a) =>
    `diff --git ${a} ${b}\nindex 1..2 100644\n--- ${a}\n+++ ${b}\n@@ -1 +1 @@\n-x\n+y\n`;

describe('stashFiles', () => {
    it('pairs each file with its own patch, in the daemon order', () => {
        const diff = header('a/one.txt', 'b/one.txt') + header('a/two.txt', 'b/two.txt');
        const [one, two] = stashFiles({ files: ['two.txt', 'one.txt'], diff });

        expect(one?.path).toBe('two.txt');
        expect(one?.patch).toContain('+++ b/two.txt');
        expect(one?.patch).not.toContain('one.txt');
        expect(two?.patch).toContain('+++ b/one.txt');
    });

    it('finds paths with spaces and with " b/" inside', () => {
        const diff = header('a/my file.txt', 'b/my file.txt') + header('a/dir b/x.txt', 'b/dir b/x.txt');
        const files = stashFiles({ files: ['my file.txt', 'dir b/x.txt'], diff });

        expect(files.map(file => file.patch !== undefined)).toEqual([true, true]);
    });

    it('reads back paths git quotes: UTF-8 bytes, quotes, tabs and backslashes', () => {
        const names = ['café.txt', 'say "hi".txt', 'tab\there.txt', 'back\\slash.txt', 'ключ.txt'];
        const quoted = [
            '"café.txt"'.replace('é', '\\303\\251'),
            '"say \\"hi\\".txt"',
            '"tab\\there.txt"',
            '"back\\\\slash.txt"',
            '"' +
                'ключ'
                    .split('')
                    .map(c => [...new TextEncoder().encode(c)].map(b => `\\${b.toString(8)}`).join(''))
                    .join('') +
                '.txt"',
        ];
        const diff = quoted.map(name => header(`"a/${name.slice(1, -1)}"`, `"b/${name.slice(1, -1)}"`)).join('');
        const files = stashFiles({ files: names, diff });

        expect(files.map(file => file.patch !== undefined)).toEqual([true, true, true, true, true]);
        expect(files[0]?.patch).toContain('+++ "b/caf\\303\\251.txt"');
    });

    it('leaves a file the patch does not name without a patch', () => {
        expect(stashFiles({ files: ['gone.txt'], diff: header('a/other.txt', 'b/other.txt') })).toEqual([
            { path: 'gone.txt', patch: undefined },
        ]);
    });
});
