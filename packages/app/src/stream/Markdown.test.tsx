import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { FixtureTransport } from '../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../stores';
import { AssistantMessage } from './AssistantMessage';
import { Markdown } from './Markdown';
import { AttachmentReferences } from './markdown/AttachmentReferences';
import { WidgetStreamingContext } from './markdown/widgetContext';
import { personMarkdown } from './personMarkdown';
import { type StreamLinks, StreamLinksContext } from './StreamLinks';

// A file chip knows the project's folders, so the text is drawn inside a window that has a project selected.
let store: RootStore;

beforeAll(async () => {
    store = new RootStore(new FixtureTransport());
    await store.load();
});

afterAll(() => store.dispose());

const html = (text: string, links: StreamLinks = {}, props: { streaming?: boolean; fromPerson?: boolean } = {}) =>
    renderToStaticMarkup(
        <RootStoreProvider value={store}>
            <StreamLinksContext value={links}>
                <Markdown text={text} {...props} />
            </StreamLinksContext>
        </RootStoreProvider>
    );

const reply = (text: string, streaming = false) =>
    renderToStaticMarkup(
        <RootStoreProvider value={store}>
            <StreamLinksContext value={{}}>
                <AssistantMessage text={text} at={0} streaming={streaming} />
            </StreamLinksContext>
        </RootStoreProvider>
    );

describe('Markdown', () => {
    it('draws numbered items that continue the numbering under a heading line as a list', () => {
        const out = html('**First**\n1. One\n2. Two\n\n**Second**\n3. Three\n4. Four');

        expect(out).toMatch(/<ol [^>]*start="3"/);
        expect(out).not.toMatch(/Second[^<]*<\/strong>[^<]*3\./);
    });

    describe('assistant widgets', () => {
        const widget = '<title>Workspace totals</title>';

        it('opens a widget in a marked fence while the answer streams', () => {
            const out = reply(`Overview\n\n\`\`\`clowdy-ui\n${widget}`, true);

            expect(out).toMatch(/Overview.*data-streamdown="widget"/s);
            expect(out).not.toContain(widget);
        });

        it('keeps a DIL code sample in an assistant answer as source', () => {
            const out = reply(`\`\`\`dil\n${widget}\n\`\`\``);

            expect(out).toContain('data-streamdown="code-block"');
            expect(out).not.toContain('data-streamdown="widget"');
        });

        it('keeps widget fences in user messages as source even inside a widget-enabled parent', () => {
            const out = html(`\`\`\`clowdy-ui\n${widget}\n\`\`\``, {}, { fromPerson: true });

            expect(out).toContain('data-streamdown="code-block"');
            expect(out).not.toContain('data-streamdown="widget"');

            const nested = renderToStaticMarkup(
                <RootStoreProvider value={store}>
                    <StreamLinksContext value={{}}>
                        <WidgetStreamingContext value={false}>
                            <Markdown text={`\`\`\`clowdy-ui\n${widget}\n\`\`\``} fromPerson />
                        </WidgetStreamingContext>
                    </StreamLinksContext>
                </RootStoreProvider>
            );
            expect(nested).toContain('data-streamdown="code-block"');
            expect(nested).not.toContain('data-streamdown="widget"');
        });

        it('opens a live HTML preview in a clowdy-preview fence for assistant answers only', () => {
            const mockup = '<div><h1>Mockup</h1></div>';
            const out = reply(`Look\n\n\`\`\`clowdy-preview\n${mockup}\n\`\`\``);

            expect(out).toMatch(/Look.*data-streamdown="preview"/s);
            expect(out).not.toContain('data-streamdown="code-block"');

            const userOut = html(`\`\`\`clowdy-preview\n${mockup}\n\`\`\``, {}, { fromPerson: true });
            expect(userOut).toContain('data-streamdown="code-block"');
            expect(userOut).not.toContain('data-streamdown="preview"');

            const htmlSample = reply(`\`\`\`html\n${mockup}\n\`\`\``);
            expect(htmlSample).toContain('data-streamdown="code-block"');
            expect(htmlSample).not.toContain('data-streamdown="preview"');
        });
    });

    describe('agent recaps', () => {
        it('renders a trailing prose recap inside a card with clickable Markdown links', () => {
            const out = reply('Setup is complete.\n\n:::recap\nSee the [guide](https://example.com).\n:::');

            expect(out).toMatch(
                /Setup is complete\..*data-message-recap[^>]*data-variant="filled".*href="https:\/\/example\.com\/"/s
            );
            expect(out).not.toContain(':::');
        });

        it('keeps status markers from older recaps as ordinary Markdown', () => {
            const out = reply(':::recap\n-[done] Build\n-[x] Test\n- [~] Review\n:::');

            expect(out).toContain('-[done] Build');
            expect(out).toContain('-[x] Test');
            expect(out).toMatch(/data-streamdown="list-item"[^>]*>\[~\] Review/);
        });

        it('shows ordinary Markdown before a streaming recap closes', () => {
            const out = reply(':::recap\n**Review** is running\n::', true);

            expect(out).toMatch(/data-message-recap.*data-streamdown="strong".*Review/s);
            expect(out).not.toContain('::');
        });

        it('keeps checklist-like lines inside a fenced code block within a recap as code', () => {
            const out = reply(':::recap\n```markdown\n[done] Example\n```\n:::');

            expect(out).toContain('[done] Example');
            expect(out).not.toContain('data-streamdown="list-item"');
        });

        it('keeps literal recap syntax in a fenced code example', () => {
            const out = reply('```markdown\n:::recap\nExample\n:::');

            expect(out).toContain(':::recap');
            expect(out).not.toContain('data-message-recap');
        });

        it('renders a recap after a fenced code example in a list', () => {
            const out = reply('- ```txt\n  example\n  ```\n\n:::recap\nThe example is ready.\n:::');

            expect(out).toMatch(/data-message-recap.*The example is ready\./s);
        });

        it('keeps recap syntax in a message written by the user', () => {
            const out = html(':::recap\nExample\n:::', {}, { fromPerson: true });

            expect(out).toContain(':::recap');
            expect(out).not.toContain('data-message-recap');
        });

        it('renders a closed recap cleanly even when sections follow it', () => {
            const out = reply(
                'Summary line.\n\n:::recap\n- First bullet\n- Second bullet\n:::\n\n### Verification & Notes\n\n- Passed'
            );

            expect(out).not.toContain(':::');
            expect(out).toMatch(
                /Summary line\..*data-message-recap[^>]*>.*First bullet.*Second bullet.*<\/div>.*<h3[^>]*>Verification &amp; Notes<\/h3>.*Passed/s
            );
        });

        it('keeps streaming trailing content after a recap closes', () => {
            const out = reply('Intro.\n\n:::recap\nShort takeaway.\n:::\n\n### Notes\n\nStill **streaming', true);

            expect(out).not.toContain(':::');
            expect(out).toMatch(
                /Intro\..*data-message-recap[^>]*>.*Short takeaway\..*<h3[^>]*>.*Notes.*<\/h3>.*data-streamdown="strong".*streaming/s
            );
        });

        it('keeps surrounding sections in a single Markdown root when the recap is empty or hidden', () => {
            const empty = reply('Intro.\n\n:::recap\n\n:::\n\n### Notes\n\nDone');

            expect(empty).not.toContain('data-message-recap');
            expect(empty).not.toContain(':::');
            expect(empty.match(/streamdown:root/g)).toHaveLength(1);
            expect(empty).toMatch(/Intro\..*<h3[^>]*>Notes<\/h3>.*Done/s);
        });

        it('keeps 4-space indented recap syntax literal', () => {
            const out = reply('    :::recap\n    Example\n    :::');

            expect(out).toContain(':::recap');
            expect(out).not.toContain('data-message-recap');
        });
    });

    it('renders emphasis, lists and links as elements', () => {
        const out = html('**Plan** with a [link](https://example.com).\n\n1. first\n2. second\n\n- a\n- b');

        expect(out).toContain('data-streamdown="strong"');
        expect(out).toContain('href="https://example.com/"');
        expect(out).toContain('data-streamdown="ordered-list"');
        expect(out).toContain('data-streamdown="unordered-list"');
        expect(out.match(/data-streamdown="list-item"/g)).toHaveLength(4);
    });

    it('renders a table in a scrolling wrapper', () => {
        const out = html('| a | b |\n|---|---|\n| 1 | 2 |');

        expect(out).toContain('data-streamdown="table-wrapper"');
        expect(out).toContain('data-streamdown="table-header-cell"');
        expect(out).toContain('data-streamdown="table-cell"');
    });

    it('does not run raw HTML', () => {
        const out = html('Hello <img src=x onerror=alert(1)> and\n\n<script>alert(1)</script>');

        expect(out).not.toContain('<script');
        expect(out).not.toContain('onerror');
    });

    it('does not link an unsafe protocol', () => {
        const out = html('[click](javascript:alert(1))');

        expect(out).not.toContain('javascript:');
        expect(out).toContain('click');
    });

    it('keeps a colourful service mark in its own colour, and a black one in the link colour', () => {
        const gitlab = html('[GitLab](https://gitlab.com/gitlab-org/gitlab)');
        const github = html('[PR #62](https://github.com/reforma-ai/clowdy/pull/62)');

        expect(gitlab).toContain('fill="#FC6D26"');
        expect(github).toContain('data-link-mark="GitHub"');
        expect(github).not.toContain('fill="#');
    });

    it('draws the Slack mark in its four colours', () => {
        const slack = html('[Slack](https://clowdy.slack.com)');

        expect(slack).toContain('fill="#E01E5A"');
        expect(slack).toContain('fill="#36C5F0"');
        expect(slack).toContain('fill="#2EB67D"');
        expect(slack).toContain('fill="#ECB22E"');
    });

    it('draws the Figma mark in its five colours', () => {
        const figma = html('[Figma](https://www.figma.com/design/abc)');

        expect(figma).toContain('fill="#F24E1E"');
        expect(figma).toContain('fill="#FF7262"');
        expect(figma).toContain('fill="#A259FF"');
        expect(figma).toContain('fill="#1ABCFE"');
        expect(figma).toContain('fill="#0ACF83"');
    });

    it('draws a known service mark on its link and none on another host', () => {
        const out = html('[PR #62](https://github.com/reforma-ai/clowdy/pull/62) and [site](https://example.com/docs)');

        expect(out).toContain('data-link-mark="GitHub"');
        expect(out.match(/data-link-mark=/g)).toHaveLength(1);
        expect(out).toContain('href="https://example.com/docs"');
    });

    it('links what the app opens in the browser, https, and leaves the rest as text', () => {
        const out = html(
            '[docs](https://example.com/a), [plain](http://example.com/b), [mail](mailto:a@b.co), ' +
                '[unresolved](docs/overview#intro) and [unsafe](javascript:alert%281%29)'
        );

        expect(out).toContain('href="https://example.com/a"');
        expect(out).toContain('data-color="inherit"');
        expect(out).not.toContain('data-color="primary"');
        expect(out).not.toContain('href="http://');
        expect(out).not.toContain('mailto:');
        expect(out).toContain('plain');
        expect(out).toContain('mail');
        expect(out).toContain('unresolved');
        expect(out).toContain('unsafe');
        expect(out).not.toMatch(/href="(?:docs\/overview|javascript:)/);
        expect(out).not.toContain('[blocked]');
    });

    it('does not make a link of one that is still arriving', () => {
        const out = html('See [the plan](https://exa', {}, { streaming: true });

        expect(out).not.toContain('href=');
        expect(out.replace(/<[^>]*>/g, '')).toContain('See the plan');
    });

    it('shows an image given as data, and drops one with a script for a source', () => {
        const out = html('![chart](data:image/png;base64,iVBORw0KGgo=) ![bad](javascript:alert(1))');

        expect(out).toContain('src="data:image/png;base64,iVBORw0KGgo="');
        expect(out).not.toContain('javascript:');
    });

    it('preserves local workspace, temp, and file:// image paths for the image loader without enabling https or UNC images', () => {
        const imagePathBlob = async () => new Blob(['png'], { type: 'image/png' });
        const out = html(
            '![Rel](./docs/arch.png) ![Abs](/tmp/shot.png) ![File](file:///tmp/flow.svg) ![Win](C:\\Users\\me\\shot.png) ![Unc](file://attacker/share/x.png) ![Web](https://evil.example/p.png)',
            { imagePathBlob }
        );

        expect(out).toContain('data-image-path="./docs/arch.png"');
        expect(out).toContain('data-image-path="/tmp/shot.png"');
        expect(out).toContain('data-image-path="/tmp/flow.svg"');
        expect(out).toContain('data-image-path="C:\\Users\\me\\shot.png"');
        expect(out).not.toContain('data-image-path="//attacker/share/x.png"');
        expect(out).not.toContain('data-image-path="https://evil.example/p.png"');
        expect(out).not.toContain('[blocked]');
    });

    it('keeps the formatting HTML of an agent as elements', () => {
        const out = html('Use <b>bold</b> and <script>alert(1)</script>');

        expect(out).toContain('<b>bold</b>');
        expect(out).not.toContain('<script');
    });

    it('keeps a fenced block with a language as code', () => {
        const out = html('```ts\nconst a = 1;\n```');

        expect(out).toContain('data-streamdown="code-block"');
        expect(out).not.toContain('data-streamdown="code-block-header"');
        expect(out).toContain('aria-label="Copy code"');
    });

    describe('runnable commands', () => {
        const RUN = 'aria-label="Run in terminal"';
        const onRunCommand = async () => undefined;
        const reply = (text: string, links: StreamLinks = {}, streaming = false) =>
            renderToStaticMarkup(
                <RootStoreProvider value={store}>
                    <StreamLinksContext value={{ onRunCommand, ...links }}>
                        <AssistantMessage text={text} at={0} streaming={streaming} />
                    </StreamLinksContext>
                </RootStoreProvider>
            );

        it('gives a command the agent marked a button that runs it, and no other block', () => {
            expect(reply('```bash run\ngh auth login\n```')).toContain(RUN);
            expect(reply('```bash\ngh auth login\n```')).not.toContain(RUN);
            expect(reply('```js run\nalert(1)\n```')).not.toContain(RUN);
            expect(reply('```bash run\n```')).not.toContain(RUN);
        });

        it('waits for the whole command while the message is still arriving', () => {
            expect(reply('```bash run\nrm -rf ./', {}, true)).not.toContain(RUN);
            expect(reply('```bash run\nrm -rf ./dist\n```\n\nThen', {}, true)).toContain(RUN);
        });

        it('does not run half a command of an answer that was stopped, in a list as well', () => {
            const whole = '```bash run\nls\n```\n\n';

            expect(reply('```bash run\nrm -rf ./')).not.toContain(RUN);
            expect(reply('1. Clean:\n\n    ```bash run\n    rm -rf ./')).not.toContain(RUN);
            expect(reply(`${whole}\`\`\`bash run\nrm -rf ./`).split(RUN)).toHaveLength(2);
            expect(reply('1. Clean:\n\n    ```bash run\n    rm -rf ./dist\n    ```')).toContain(RUN);
        });

        it('offers it only in what an agent wrote in the chat, on a device it can be run on', () => {
            const text = '```bash run\ngh auth login\n```';

            expect(html(text, { onRunCommand })).not.toContain(RUN);
            expect(html(text, { onRunCommand }, { fromPerson: true })).not.toContain(RUN);
            expect(reply(text, { onRunCommand: undefined })).not.toContain(RUN);
            expect(reply(text, { machineContentUnavailable: true })).not.toContain(RUN);
        });
    });

    it('keeps Mermaid source available before a diagram can render', () => {
        const out = html('```mermaid\nflowchart TD\nA --> B\n```');

        expect(out).toContain('flowchart TD');
        expect(out).toContain('aria-label="Copy code"');
        expect(out).not.toContain('data:image/svg+xml');
    });

    it('renders attachment references only in the context of their message', () => {
        const text = 'See `attachment:att_first:Image 1`';
        const render = (files: { id: string; name: string; mediaType: string; size: number }[]) =>
            renderToStaticMarkup(
                <RootStoreProvider value={store}>
                    <StreamLinksContext value={{}}>
                        <AttachmentReferences value={files}>
                            <Markdown text={text} fromPerson />
                        </AttachmentReferences>
                    </StreamLinksContext>
                </RootStoreProvider>
            );
        expect(render([{ id: 'att_first', name: 'photo.png', mediaType: 'image/png', size: 1 }])).toContain(
            'title="photo.png"'
        );
        expect(render([{ id: 'att_other', name: 'photo.png', mediaType: 'image/png', size: 1 }])).toContain(
            'Image 1 unavailable'
        );
        expect(html(text)).toContain('data-streamdown="inline-code"');
    });

    it('splits adjacent attachment references inside a single inline code span', () => {
        const files = [
            { id: 'att_1', name: 'one.png', mediaType: 'image/png', size: 1 },
            { id: 'att_2', name: 'two.png', mediaType: 'image/png', size: 1 },
        ];
        const out = renderToStaticMarkup(
            <RootStoreProvider value={store}>
                <StreamLinksContext value={{}}>
                    <AttachmentReferences value={files}>
                        <Markdown text={'Two `attachment:att_1:Image 1``attachment:att_2:Image 2`'} fromPerson />
                    </AttachmentReferences>
                </StreamLinksContext>
            </RootStoreProvider>
        );
        expect(out).toContain('title="one.png"');
        expect(out).toContain('title="two.png"');
        expect(out).not.toContain('attachment:att_1');

        const partial = renderToStaticMarkup(
            <RootStoreProvider value={store}>
                <StreamLinksContext value={{}}>
                    <AttachmentReferences value={[files[0]!]}>
                        <Markdown text={'Mixed `attachment:att_1:Image 1``cht_missing`'} fromPerson />
                    </AttachmentReferences>
                </StreamLinksContext>
            </RootStoreProvider>
        );
        expect(partial).toContain('title="one.png"');
        expect(partial).toContain('<code data-streamdown="inline-code">cht_missing</code>');
    });

    describe('chips', () => {
        const links: StreamLinks = {
            taskOfKey: key => (key === 'CAR-24' ? { id: 't-24', key, title: 'Rebuild the form' } : undefined),
        };

        it('shows the file name in a chip with the whole path as its accessible name', () => {
            const out = html('Edit `src/booking/price.ts` next.');

            expect(out).toContain('data-streamdown="inline-code-chip"');
            expect(out).toContain('>price.ts<');
            expect(out).toContain('aria-label="Open src/booking/price.ts"');
        });

        it('draws a task of the project as a task chip, and any other key as code', () => {
            const out = html('See `CAR-24`.', links);
            expect(out).not.toContain('title="Rebuild the form"');
            expect(out).toContain('data-tone="accent"');
            expect(out).toContain('aria-label="CAR-24, In progress"');
            expect(html('See `CAR-99`.', links)).toContain('data-streamdown="inline-code"');
            expect(html('See `CAR-24`.')).toContain('data-streamdown="inline-code"');
        });

        it('leaves code that is not a path as code', () => {
            const out = html('Run `bun test` and read `*.ts` or `/`.');

            expect(out).not.toContain('inline-code-chip');
            expect(out.match(/data-streamdown="inline-code"/g)).toHaveLength(3);
            expect(out).not.toContain('aria-label="Copy code"');
        });

        it('puts the file chip over a fenced block that names its file, with the lines it cites', () => {
            const out = html('```12:20:src/booking/price.ts\nconst a = 1;\n```');

            expect(out).toContain('data-streamdown="code-block-header"');
            expect(out).toContain('>price.ts (12-20)<');
            expect(out).toContain('aria-label="Copy code"');
        });

        it('normalizes file:// links into file chips instead of blocking them', () => {
            const out = html(
                'See [antigravity.ts](file:///Users/dev/clowdy/antigravity.ts), [range](file:///Users/dev/clowdy/antigravity.ts#L10-L20), [spaced](file:///Users/dev/Application%20Support/Clowdy%20Dev/SKILL.md), [win](file:///C:/Users/dev/notes.md#L5), and [root](file:///).'
            );

            expect(out).not.toContain('[blocked]');
            expect(out.match(/data-streamdown="inline-code-chip"/g)).toHaveLength(4);
            expect(out).toContain('aria-label="Open /Users/dev/clowdy/antigravity.ts"');
            expect(out).toContain('>antigravity.ts (10-20)<');
            expect(out).toContain('aria-label="Open /Users/dev/Application Support/Clowdy Dev/SKILL.md"');
            expect(out).toContain('>notes.md (5)<');
            expect(out).toContain('root');

            const person = html(
                'See [antigravity.ts](file:///Users/dev/clowdy/antigravity.ts).',
                {},
                { fromPerson: true }
            );

            expect(person).not.toContain('[blocked]');
            expect(person).toContain('data-streamdown="inline-code-chip"');
        });

        it('normalizes chat:// and conversation:// links into chat chips or plain text instead of blocking them', () => {
            const links: StreamLinks = {
                chatOfId: id =>
                    id === 'cht_01MA7CaseID' ? { id: 'cht_01MA7CaseID', title: 'Review thread' } : undefined,
            };
            const out = html(
                'See [thread](chat://cht_01MA7CaseID), [legacy](conversation://cht_01MA7CaseID), [unknown](chat://abc), [space](chat://%20), and [empty](chat://).',
                links
            );

            expect(out).not.toContain('[blocked]');
            expect(out.match(/data-streamdown="inline-code-chip"/g)).toHaveLength(2);
            expect(out).toContain('Review thread');
            expect(out).toContain('unknown');
            expect(out).toContain('space');
            expect(out).not.toContain('<code data-streamdown="inline-code">space</code>');
            expect(out).toContain('empty');

            const person = html('Open [thread](chat://cht_01MA7CaseID).', links, { fromPerson: true });

            expect(person).not.toContain('[blocked]');
            expect(person).toContain('data-streamdown="inline-code-chip"');
            expect(person).toContain('Review thread');
        });

        it.each([{ fromPerson: true }, {}, { streaming: true }])(
            'renders Markdown links to absolute files as chips (%j)',
            props => {
                const out = html(
                    'See [Screenshot](/tmp/clowdy-worktrees-space-picker.png), ' +
                        '[notes](</Users/dev/My Notes/note%231.md:12>), [Windows](C:/Users/dev/notes.md#L5-L9), ' +
                        '[web relative](//example.com/readme.md), and [web](https://example.com/readme.md).',
                    {},
                    props
                );

                expect(out.match(/data-streamdown="inline-code-chip"/g)).toHaveLength(3);
                expect(out).toContain('aria-label="Open /tmp/clowdy-worktrees-space-picker.png"');
                expect(out).toContain('>note#1.md (12)<');
                expect(out).toContain('>notes.md (5-9)<');
                expect(out.replace(/<[^>]*>/g, '')).toContain('web relative');
                expect(out).toContain('href="https://example.com/readme.md"');
            }
        );

        it.each([{ fromPerson: true }, {}, { streaming: true }])(
            'renders Markdown links to relative files as chips (%j)',
            props => {
                const out = html(
                    'See [Limits](packages/protocol/src/api.ts:497), [notes](./My%20Notes/note.md#L12-L14), ' +
                        '[Readme](README.md), [build](deploy/Dockerfile:6), [config](@scope/config.ts:8), ' +
                        '[Release setup](apps/mobile/RELEASING.md#iphone-and-ipad), ' +
                        '[web](https://example.com/api.ts#L10), ' +
                        'and [section](#overview).',
                    {},
                    props
                );

                expect(out.match(/data-streamdown="inline-code-chip"/g)).toHaveLength(6);
                expect(out).toContain('aria-label="Open packages/protocol/src/api.ts:497"');
                expect(out).toContain('aria-label="Open My Notes/note.md:12"');
                expect(out).toContain('aria-label="Open README.md"');
                expect(out).toContain('aria-label="Open deploy/Dockerfile:6"');
                expect(out).toContain('aria-label="Open @scope/config.ts:8"');
                expect(out).toContain('aria-label="Open apps/mobile/RELEASING.md"');
                expect(out).toContain('href="https://example.com/api.ts#L10"');
                expect(out).not.toContain('aria-label="Open #overview');
            }
        );
    });

    describe("a person's text", () => {
        it('renders an unfenced JSON property as one compact block between the surrounding paragraphs', () => {
            const snippet =
                '"files": {\n\n        "includes": [\n\n            "**",\n\n            "!**/*.svg",\n\n            "]} @src/a.ts"\n\n        ]\n\n    }';
            const rendered = personMarkdown(`Before\n\n${snippet}\n\nAfter`);
            expect(rendered).toBe(
                `Before\n\n\x60\x60\x60json\n${snippet.replaceAll('\n\n', '\n')}\n\x60\x60\x60\n\nAfter`
            );

            const out = html(rendered, {}, { fromPerson: true });
            expect(out.match(/data-streamdown="code-block"/g)).toHaveLength(1);
            expect(out).toMatch(/Before[\s\S]*data-streamdown="code-block"[\s\S]*files[\s\S]*includes[\s\S]*After/);
        });

        it('renders same-line triple backticks as a block and keeps spaced backticks literal', () => {
            const message = '` ` ` and `inline` and `trailing spaces   `\n```this is a code block```\nAfter the block';
            const out = html(personMarkdown(message), {}, { fromPerson: true });

            expect(out).toContain('` ` ` and ');
            expect(out.match(/data-streamdown="inline-code"/g)).toHaveLength(2);
            expect(out).toContain('>trailing spaces   </code>');
            expect(out.match(/data-streamdown="code-block"/g)).toHaveLength(1);
            expect(out).toContain('this is a code block');
            expect(out).toContain('After the block');
        });

        it('shows single-line code sent before the closing backticks were typed', () => {
            const out = html(personMarkdown('```if I start code block, I dont see it'), {}, { fromPerson: true });

            expect(out).toContain('data-streamdown="code-block"');
            expect(out).toContain('if I start code block, I dont see it');
        });

        it('keeps unmatched runs of backticks visible in prose and on their own line', () => {
            const run = '`'.repeat(32);
            const prose = `Prose \`\`\`dsf${run} continues`;
            const out = html(
                personMarkdown(`${prose}\n\n${run}\n\nMore **prose**\n\n${run.slice(1)}`),
                {},
                { fromPerson: true }
            );

            expect(out).toContain(prose);
            expect(out).toContain(`>${run}<`);
            expect(out).toContain(`>${run.slice(1)}<`);
            expect(out).toContain('data-streamdown="strong">prose<');
            expect(out).not.toContain('data-streamdown="code-block"');
            expect(out).not.toContain('data-streamdown="inline-code"');
        });

        it('keeps longer matching fences as code blocks', () => {
            const out = html(personMarkdown('````md\n```text\nexample\n```\n````'), {}, { fromPerson: true });

            expect(out).toContain('data-streamdown="code-block"');
            expect(out).toContain('```text');
        });

        it('keeps raw HTML as characters and single line breaks as they are', () => {
            const out = html('first\nsecond <b>x</b>', {}, { fromPerson: true });

            expect(out).not.toContain('<b>');
            expect(out).toContain('&lt;b&gt;');
            expect(out).toContain('first\nsecond');
        });
    });

    it('closes Markdown that is still arriving and keeps inline code chips intact while streaming', () => {
        expect(html('Half **bold', {}, { streaming: true })).toContain('data-streamdown="strong"');

        const streamingChips = html(
            'Edit `src/booking/price.ts` and `CAR-24` and run `bun test`.',
            { taskOfKey: key => (key === 'CAR-24' ? { id: 't-24', key, title: 'Rebuild the form' } : undefined) },
            { streaming: true }
        );
        expect(streamingChips).toContain('data-streamdown="inline-code-chip"');
        expect(streamingChips).toContain('aria-label="Open src/booking/price.ts"');
        expect(streamingChips).toContain('aria-label="CAR-24, In progress"');
        expect(streamingChips).toContain('data-streamdown="inline-code"');
        expect(streamingChips).not.toContain('--sd-delay:');
    });
});
