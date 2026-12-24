import { describe, expect, it } from 'vitest';

import { personMarkdown, resolveFileMention } from './personMarkdown';

const tasks = new Map([['CAR-24', { id: 't-24', key: 'CAR-24', title: 'Rebuild the form' }]]);
const taskOfKey = (key: string) => tasks.get(key);
const skills = new Map([['review', { name: 'review', description: 'Review a diff' }]]);
const skillOfName = (name: string) => skills.get(name);
const chats = new Map([['cht_01MA638H34ZEZ9AB4WXR9ZATBY', { id: 'cht_01MA638H34ZEZ9AB4WXR9ZATBY', title: 'Review' }]]);
const chatOfId = (id: string) => chats.get(id);

describe('personMarkdown', () => {
    it('turns a mentioned file into inline code, which the stream draws as a chip', () => {
        expect(personMarkdown('Look at @src/booking/price.ts now', { taskOfKey })).toBe(
            'Look at `src/booking/price.ts` now'
        );
    });

    it('leaves the dot that ends a sentence outside the path', () => {
        expect(personMarkdown('Read @src/a.ts.', { taskOfKey })).toBe('Read `src/a.ts`.');
        expect(personMarkdown('See (@src/a.ts)', { taskOfKey })).toBe('See (`src/a.ts`)');
    });

    it('takes a quoted path with a space whole', () => {
        expect(personMarkdown('Open @"notes/my plan.md" please', { taskOfKey })).toBe('Open `notes/my plan.md` please');
    });

    it('turns a key of a task the project has into inline code, and leaves any other key alone', () => {
        expect(personMarkdown('Do CAR-24 first, then CAR-99', { taskOfKey })).toBe('Do `CAR-24` first, then CAR-99');
        expect(personMarkdown('Do CAR-24', undefined)).toBe('Do CAR-24');
    });

    it('leaves what is not a file alone', () => {
        expect(personMarkdown('mail me @home or at a@b.c', { taskOfKey })).toBe('mail me @home or at a@b.c');
        expect(personMarkdown('the @decorator pattern', { taskOfKey })).toBe('the @decorator pattern');
    });

    it('does not touch a fenced block', () => {
        const text = '```\n@src/a.ts and CAR-24\n```\nthen @src/a.ts';

        expect(personMarkdown(text, { taskOfKey })).toBe('```\n@src/a.ts and CAR-24\n```\nthen `src/a.ts`');
    });

    it('does not break a path that holds a backtick', () => {
        expect(personMarkdown('@src/a`b.ts', { taskOfKey })).toBe('@src/a`b.ts');
    });

    it('does not read a part of a URL as a mention', () => {
        const url = 'see https://cdn.example.com/npm/@scope/pkg@1.0.0/dist/index.js and https://a.b/@c.js';

        expect(personMarkdown(url, { taskOfKey })).toBe(url);
    });

    it('does not touch inline code, where a branch name or a command may hold a key', () => {
        const text = 'use `feature/CAR-24-form` or `git checkout CAR-24` or ``@src/a.ts`` then @src/a.ts';

        expect(personMarkdown(text, { taskOfKey })).toBe(
            'use `feature/CAR-24-form` or `git checkout CAR-24` or ``@src/a.ts`` then `src/a.ts`'
        );
    });

    it('takes a task key at the start of a word or in brackets and quotes, not in the middle of a name', () => {
        expect(personMarkdown('(CAR-24) and "CAR-24" and CAR-24-form and foo-CAR-24', { taskOfKey })).toBe(
            '(`CAR-24`) and "`CAR-24`" and CAR-24-form and foo-CAR-24'
        );
    });

    it('closes a fenced block only with a fence of the same kind and length', () => {
        const nested = '````\n```\n@src/a.ts\n```\n@src/b.ts\n````\n@src/c.ts';
        const mixed = '```\n~~~\n@src/a.ts\n~~~\n```\n@src/b.ts';

        expect(personMarkdown(nested, { taskOfKey })).toBe('````\n```\n@src/a.ts\n```\n@src/b.ts\n````\n`src/c.ts`');
        expect(personMarkdown(mixed, { taskOfKey })).toBe('```\n~~~\n@src/a.ts\n~~~\n```\n`src/b.ts`');
    });

    it('does not take ```code``` on one line for a fence', () => {
        expect(personMarkdown('```code``` then @src/a.ts', { taskOfKey })).toBe('```code``` then `src/a.ts`');
        const spans = '```first``` then ```second```';
        expect(personMarkdown(spans)).toBe(spans);
    });

    it('turns a skill of the person, asked for as /name or $name, into inline code with the name as it was picked', () => {
        expect(personMarkdown('A po /review tut', { skillOfName })).toBe('A po `/review` tut');
        expect(personMarkdown('Run $review now', { skillOfName })).toBe('Run `/review` now');
        expect(personMarkdown('/review.', { skillOfName })).toBe('`/review`.');
    });

    it('leaves a word that is not a skill of the person, or only starts like one, alone', () => {
        expect(personMarkdown('Use /deploy or $HOME', { skillOfName })).toBe('Use /deploy or $HOME');
        expect(personMarkdown('Read /review.md and /review/a and a/review', { skillOfName })).toBe(
            'Read /review.md and /review/a and a/review'
        );
        expect(personMarkdown('Do /review', undefined)).toBe('Do /review');
    });

    it('does not touch a skill in a code span or a fenced block', () => {
        expect(personMarkdown('say `/review` then /review', { skillOfName })).toBe('say `/review` then `/review`');
        expect(personMarkdown('```\n/review\n```', { skillOfName })).toBe('```\n/review\n```');
    });

    it('turns a known chat ID into inline code and leaves an unknown one or a code span alone', () => {
        const id = 'cht_01MA638H34ZEZ9AB4WXR9ZATBY';
        expect(personMarkdown(`See ${id} and cht_unknown.`, { chatOfId })).toBe(`See \`${id}\` and cht_unknown.`);
        expect(personMarkdown(`(${id}) and ${id}-tail and \`${id}\``, { chatOfId })).toBe(
            `(\`${id}\`) and ${id}-tail and \`${id}\``
        );
        expect(personMarkdown(`See ${id}`, undefined)).toBe(`See ${id}`);
    });

    it('resolves quoted folders when allowFolderPath is enabled and rejects slash-only paths', () => {
        expect(resolveFileMention('my docs', undefined)).toBeUndefined();
        expect(resolveFileMention('my docs', undefined, { allowFolderPath: true })).toEqual({
            path: 'my docs',
            trailing: '',
        });
        expect(resolveFileMention('/', undefined, { allowFolderPath: true })).toBeUndefined();
        expect(resolveFileMention('\\\\', undefined, { allowFolderPath: true })).toBeUndefined();
        expect(resolveFileMention(' / ', undefined, { allowFolderPath: true })).toBeUndefined();
    });

    it('separates adjacent backticked attachment, comment, and chat references instead of escaping backticks', () => {
        const chatId = 'cht_01MA638H34ZEZ9AB4WXR9ZATBY';
        expect(
            personMarkdown(
                `Look \`attachment:att_1:Image 1\`\`attachment:att_2:Image 3\`\`${chatId}\` and \`\`\` \`attachment:att_1:Image 1\`\`attachment:att_2:Image 3\` \`\`\``,
                { chatOfId }
            )
        ).toBe(
            `Look \`attachment:att_1:Image 1\` \`attachment:att_2:Image 3\` \`${chatId}\` and \`\`\` \`attachment:att_1:Image 1\`\`attachment:att_2:Image 3\` \`\`\``
        );
        expect(personMarkdown('Keep `cht_missing1``cht_missing2`', { chatOfId })).toBe(
            'Keep `cht_missing1``cht_missing2`'
        );
    });
});
