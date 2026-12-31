import { expect, test } from 'bun:test';

import { withIcons } from '../src/runs/preview-icons';

const file = (body: string) => new Response(`<svg class="lucide">${body}</svg>`);

test('an icon is drawn in its place, with what the agent wrote on it', async () => {
    const asked: string[] = [];
    const fetcher = async (url: string) => {
        asked.push(url.split('/').at(-1)!);
        return file(
            '<path d="M3 10a2 2 0 0 1 .7-1.5" onload="x()" /><circle cx="11" cy="11" r="8" /><script>x()</script>'
        );
    };
    const preview = `<p><i data-lucide="test-home" class="size-4 [&>path]:fill-none"></i><i>text</i></p>`;
    const [drawn] = await withIcons([preview], fetcher);

    expect(drawn).toStartWith('<p><svg class="size-4 [&>path]:fill-none" width="24"');
    expect(drawn).toContain('<path d="M3 10a2 2 0 0 1 .7-1.5"/><circle cx="11" cy="11" r="8"/></svg><i>text</i></p>');

    // Asked for once.
    await withIcons([preview, preview], fetcher);
    expect(asked).toEqual(['test-home.svg']);
});

test('an icon in a string of a script keeps the string whole', async () => {
    const [drawn] = await withIcons(
        [`<script>b.innerHTML = "<i data-lucide='test-check'></i> Done"</script>`],
        async () => file('<path d="M20 6" />')
    );
    expect(drawn).toContain("<path d='M20 6'/></svg> Done");
    expect(drawn!.split('"')).toHaveLength(3);
});

test('an icon inside a fenced clowdy-preview keeps the fence intact', async () => {
    const preview = '```clowdy-preview\n<div><i data-lucide="test-fenced" class="size-4"></i></div>\n```';
    const [drawn] = await withIcons([preview], async () => file('<path d="M5 12h14" />'));

    expect(drawn).toStartWith('```clowdy-preview\n<div><svg class="size-4"');
    expect(drawn).toContain('<path d="M5 12h14"/></svg></div>\n```');
});

test('an icon that is unknown, unsafe to ask for or out of reach leaves its place', async () => {
    const asked: string[] = [];
    const preview = '<i data-lucide="test-none"></i><i data-lucide="../../x"></i><i data-lucide="test-off"></i>';
    const drawn = await withIcons([preview], async url => {
        asked.push(url.split('/').at(-1)!);
        if (url.includes('test-off')) throw new Error('offline');
        return new Response('', { status: 404 });
    });

    expect(drawn).toEqual([preview]);
    expect(asked).toEqual(['test-none.svg', 'test-off.svg']);

    // The source is left alone for a while after it could not be reached, so the next question does not wait for it.
    await withIcons(['<i data-lucide="test-later"></i>'], async url => {
        asked.push(url);
        return file('');
    });
    expect(asked).toHaveLength(2);
});
