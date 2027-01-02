import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { FixtureTransport } from '../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../stores';
import { StreamLinksContext } from './StreamLinks';
import { UserBubble } from './UserBubble';

// A file chip knows the project's folders, so the message is drawn inside a window that has a project selected.
let store: RootStore;

beforeAll(async () => {
    store = new RootStore(new FixtureTransport());
    await store.load();
});

afterAll(() => store.dispose());

const links = {
    taskOfKey: (key: string) => (key === 'CAR-24' ? { id: 't-24', key, title: 'Rebuild the form' } : undefined),
    skillOfName: (name: string) => (name === 'review' ? { name, description: 'Review a diff' } : undefined),
    chatOfId: (id: string) => (id === 'cht_1' ? { id, title: 'Review the API' } : undefined),
};
const written = (personOf?: (userId: string) => { isMe: boolean }) =>
    renderToStaticMarkup(
        <StreamLinksContext value={{ personOf }}>
            <UserBubble text="Look again" author={{ userId: 'usr_ana', name: 'Ana' }} at={0} />
        </StreamLinksContext>
    );
const bubble = (text: string) =>
    renderToStaticMarkup(
        <RootStoreProvider value={store}>
            <StreamLinksContext value={links}>
                <UserBubble text={text} at={0} />
            </StreamLinksContext>
        </RootStoreProvider>
    );

describe('UserBubble', () => {
    it('names another person who wrote it, with their picture, and not the person here', () => {
        const out = written(() => ({ isMe: false }));
        expect(out).toContain('Ana');
        expect(out).toContain('<svg');
        expect(written()).toContain('Ana');
        expect(written(() => ({ isMe: true }))).not.toContain('Ana');
    });

    it('shows a linked reply separately from the message without duplicating the quoted text', () => {
        const reply = { chatId: 'source-chat', itemId: 'source-item', role: 'assistant' as const, text: 'Original' };
        const out = renderToStaticMarkup(
            <StreamLinksContext value={{ hasChat: () => true, onOpenMessage: () => undefined }}>
                <UserBubble text={'> Original\n\nWhy?'} reply={reply} at={0} />
            </StreamLinksContext>
        );

        expect(out).toContain('Go to quoted message');
        expect(out.match(/Original/g)).toHaveLength(1);
        expect(out).toContain('Why?');
    });

    it("keeps the line breaks of a message the daemon wrote in the person's name", () => {
        const out = bubble('Complete task CAR-1: Fix it\n\nDescription:\nfirst\nsecond');

        expect(out).toContain('Description:\nfirst\nsecond');
        expect(out).toContain('Complete task CAR-1: Fix it');
    });

    it('renders what the message box wrote as Markdown', () => {
        expect(bubble('Make the **title** bigger')).toContain('data-streamdown="strong"');
    });

    it('shows a mentioned file as a chip, and does not read its name as emphasis', () => {
        const out = bubble('Check @pkg/__init__.py and @src/__tests__/a.ts');
        // The chips are buttons named by the whole path; the static page has no DOM to ask for roles.
        const chips = [...out.matchAll(/<button\b[^>]*\baria-label="([^"]*)"/g)].map(([, name]) => name);

        expect([chips, /data-streamdown="(strong|em)"/.test(out)]).toEqual([
            ['Open pkg/__init__.py', 'Open src/__tests__/a.ts'],
            false,
        ]);
    });

    it('shows a task of the project as a chip, and any other key as text', () => {
        const out = bubble('Do CAR-24 then CAR-99');
        const buttons = [...out.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g)].map(([, inner]) =>
            inner!.replace(/<[^>]+>/g, '')
        );

        // The task's title is its chip's tooltip, drawn on hover, so the static page names only the key.
        expect(buttons).toContainEqual(expect.stringContaining('CAR-24'));
        expect(out).toContain('CAR-99');
        expect(buttons).not.toContainEqual(expect.stringContaining('CAR-99'));
    });

    it('shows a skill the message asks for as a chip, for either spelling, and any other word as text', () => {
        const slash = bubble('Do /review please');
        const dollar = bubble('Do $review please');
        const other = bubble('Do /deploy please');

        for (const out of [slash, dollar]) {
            expect(out).toContain('title="Review a diff"');
            expect(out).toContain('>/review</span>');
        }

        expect(other).toContain('/deploy');
        expect(other).not.toContain('data-chip');
    });

    it('shows a known chat ID in plain text as a chip, and any other ID as text', () => {
        const out = bubble('See cht_1 then cht_missing');

        expect(out).toContain('data-streamdown="inline-code-chip"');
        expect(out).toContain('>Review the API<');
        expect(out).toContain('cht_missing');
    });

    it('keeps referenced and unreferenced comments as chips in the message', () => {
        const document = { kind: 'opaque' as const, generation: '12345678-1234-4123-8123-123456789abc' };
        const annotation = {
            version: 1 as const,
            id: 'note',
            owner: { projectId: 'p', draftId: 'chat' },
            comment: 'Change the title',
            page: { url: 'https://example.test', document, frame: document },
            viewport: { width: 800, height: 600 },
            target: { kind: 'element' as const, rect: { x: 0, y: 0, width: 10, height: 10 } },
            screenshotId: 'comment-image',
        };
        const out = renderToStaticMarkup(
            <UserBubble
                text={'`browser-comment:note`'}
                at={0}
                annotations={[
                    annotation,
                    {
                        ...annotation,
                        id: 'unreferenced',
                        comment: 'Remove the extra space',
                        screenshotId: 'other-image',
                    },
                ]}
            />
        );
        expect(out).toContain('data-chip');
        expect(out).not.toContain('browser-comment:note');
        expect(out).toContain('Change the title');
        expect(out).toContain('Remove the extra space');
        expect(out.match(/data-chip/g)).toHaveLength(2);
        expect(out).not.toContain('<strong>Comment');
        expect(out).not.toContain('<img');
    });

    it('shows the files of a message above its text, and no bubble for a message of files alone', () => {
        const files = [
            { id: 'a-1', name: 'shot.png', mediaType: 'image/png', size: 2048 },
            { id: 'a-2', name: 'error.log', mediaType: 'text/plain', size: 10 },
        ];
        const withText = renderToStaticMarkup(<UserBubble text="See these" attachments={files} at={0} />);
        const alone = renderToStaticMarkup(<UserBubble text="" attachments={files} at={0} />);

        expect(withText).toContain('shot.png');
        expect(withText).toContain('error.log');
        expect(withText.indexOf('shot.png')).toBeLessThan(withText.indexOf('See these'));
        expect(alone).toContain('shot.png');
        expect(alone).not.toContain('data-streamdown');
    });

    it('has no time of its own: it shows one only in the row of actions it is given', () => {
        const bare = renderToStaticMarkup(<UserBubble text="Hello" at={0} turn="i-1" />);
        const withRow = renderToStaticMarkup(<UserBubble text="Hello" at={0} turn="i-1" actions={{ show: 'hover' }} />);

        expect(bare).not.toContain('<time');
        expect(bare).not.toContain('Copy message');
        expect(withRow).toContain('<time');
        expect(withRow).toContain('Copy message');
        // The turn rail finds the message by this mark on the root, whatever the row below it.
        expect(withRow).toMatch(/^<div[^>]* data-turn="i-1"/);
        expect(withRow.indexOf('Hello')).toBeLessThan(withRow.indexOf('<time'));
    });
});
