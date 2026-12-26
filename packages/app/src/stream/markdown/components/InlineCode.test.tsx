// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FIXTURE_PROJECT_ID } from '../../../daemon/fixtureData';
import { FixtureTransport } from '../../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../../stores';
import { StreamdownInlineCode } from './InlineCode';

vi.mock('../FileChip', () => ({
    FileChip: ({ path }: { path: string }) => (
        <button type="button" data-testid="file-chip">
            {path}
        </button>
    ),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let store: RootStore;

async function draw(text: string, fileLink?: 'true' | 'relative') {
    await act(async () => {
        root.render(
            <RootStoreProvider value={store}>
                <StreamdownInlineCode data-file-link={fileLink}>{text}</StreamdownInlineCode>
            </RootStoreProvider>
        );
        await new Promise(resolve => setTimeout(resolve, 60));
    });
    await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 60));
    });
}

beforeEach(async () => {
    store = new RootStore(new FixtureTransport());
    await store.load();
    store.selectProject(FIXTURE_PROJECT_ID);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    vi.useRealTimers();
    container.remove();
    store.dispose();
    window.desktop = undefined;
});

describe('spaced paths in inline code', () => {
    it('offers an existing home path as a file chip after the owning daemon resolves it', async () => {
        const resolve = vi.spyOn(store.transport, 'resolvePath').mockResolvedValue({
            path: '/Users/dev/My Documents/report.pdf',
            kind: 'file',
            relative: null,
        });
        await draw('~/My Documents/report.pdf');
        expect(container.querySelector('[data-testid="file-chip"]')?.textContent).toBe('~/My Documents/report.pdf');
        expect(resolve).toHaveBeenCalledWith(
            FIXTURE_PROJECT_ID,
            { folderId: 'fld_car_rental', workspaceId: undefined },
            '~/My Documents/report.pdf',
            expect.any(AbortSignal)
        );
    });

    it('leaves an ambiguous missing path as code', async () => {
        vi.spyOn(store.transport, 'resolvePath').mockResolvedValue({
            path: '/tmp/missing file.txt',
            kind: null,
            relative: null,
        });
        await draw('/tmp/missing file.txt');
        expect(container.querySelector('code')?.textContent).toBe('/tmp/missing file.txt');
        expect(container.querySelector('[data-testid="file-chip"]')).toBeNull();
    });

    it('leaves an ambiguous path as code if its environment cannot be reached', async () => {
        vi.spyOn(store.transport, 'resolvePath').mockRejectedValue(new Error('offline'));
        await draw('../other folder/report.txt');
        expect(container.querySelector('code')?.textContent).toBe('../other folder/report.txt');
        expect(container.querySelector('[data-testid="file-chip"]')).toBeNull();
    });

    it('offers an explicit file reference even when its target has not been made', async () => {
        await draw('@docs/missing file.txt');
        expect(container.querySelector('[data-testid="file-chip"]')?.textContent).toBe('docs/missing file.txt');
    });

    it('keeps an explicit path with an omitted filename as code', async () => {
        await draw('@/my project/...');
        expect(container.querySelector('[data-streamdown="inline-code"]')?.textContent).toBe('@/my project/...');
        expect(container.querySelector('[data-testid="file-chip"]')).toBeNull();
    });

    it('honors a file link to a directory literally named with an ellipsis', async () => {
        await draw('/tmp/…/index.ts', 'true');
        expect(container.querySelector('[data-testid="file-chip"]')?.textContent).toBe('/tmp/…/index.ts');
    });

    it('offers explicit file references with spaces and punctuation even when missing', async () => {
        const resolve = vi.spyOn(store.transport, 'resolvePath');
        await draw('@docs/Design [draft]; notes.md');
        expect(container.querySelector('[data-testid="file-chip"]')?.textContent).toBe('docs/Design [draft]; notes.md');
        expect(resolve).not.toHaveBeenCalled();
    });

    it.each(['./clowdy build', '/usr/bin/git status', '~/bin/tool --help'])(
        'leaves %s as code when no matching file is found',
        async text => {
            vi.spyOn(store.transport, 'resolvePath').mockResolvedValue({ path: '/unused', kind: null, relative: null });
            await draw(text);
            expect(container.querySelector('code')?.textContent).toBe(text);
            expect(container.querySelector('[data-testid="file-chip"]')).toBeNull();
        }
    );

    it('keeps a command as code even when a file has the same name', async () => {
        vi.spyOn(store.transport, 'resolvePath').mockImplementation(async (_project, _place, path) => ({
            path,
            kind: 'file',
            relative: null,
        }));
        await draw('./clowdy build');
        expect(container.querySelector('code')?.textContent).toBe('./clowdy build');
        expect(container.querySelector('[data-testid="file-chip"]')).toBeNull();
    });

    it('offers a spaced path when its first word is an existing directory', async () => {
        vi.spyOn(store.transport, 'resolvePath').mockImplementation(async (_project, _place, path) => ({
            path,
            kind: path === '/tmp/My' ? 'directory' : 'file',
            relative: null,
        }));
        await draw('/tmp/My Report.pdf');
        expect(container.querySelector('[data-testid="file-chip"]')?.textContent).toBe('/tmp/My Report.pdf');
    });

    it('does not query the daemon for ordinary prose', async () => {
        const resolve = vi.spyOn(store.transport, 'resolvePath');
        await draw('arbitrary prose about this');
        expect(container.querySelector('code')?.textContent).toBe('arbitrary prose about this');
        expect(resolve).not.toHaveBeenCalled();
    });

    it('asks the active remote transport about a Windows path without using local desktop actions', async () => {
        Object.assign(store.transport, { isLocal: false });
        const resolve = vi.spyOn(store.transport, 'resolvePath').mockImplementation(async (_project, _place, path) => ({
            path,
            kind: path === 'C:\\Users\\dev\\My File.txt' ? 'file' : null,
            relative: null,
        }));
        const localOpen = vi.fn();
        window.desktop = { openPath: localOpen } as unknown as typeof window.desktop;
        await draw('C:\\Users\\dev\\My File.txt');
        expect(container.querySelector('[data-testid="file-chip"]')?.textContent).toBe('C:\\Users\\dev\\My File.txt');
        expect(resolve).toHaveBeenCalledWith(
            FIXTURE_PROJECT_ID,
            { folderId: 'fld_car_rental', workspaceId: undefined },
            'C:\\Users\\dev\\My File.txt',
            expect.any(AbortSignal)
        );
        expect(localOpen).not.toHaveBeenCalled();
        window.desktop = undefined;
    });

    it('ignores an old answer when the rendered path changes', async () => {
        let finish!: (value: { path: string; kind: 'file'; relative: null }) => void;
        vi.spyOn(store.transport, 'resolvePath').mockImplementation((_project, _place, path) =>
            path === '/tmp/old file.txt'
                ? new Promise(resolve => {
                      finish = resolve;
                  })
                : Promise.resolve({ path, kind: null, relative: null })
        );
        await draw('/tmp/old file.txt');
        await draw('/tmp/new file.txt');
        await act(async () => finish({ path: '/tmp/old file.txt', kind: 'file', relative: null }));
        expect(container.querySelector('code')?.textContent).toBe('/tmp/new file.txt');
        expect(container.querySelector('[data-testid="file-chip"]')).toBeNull();
    });
    it('bounds simultaneous lookups and shares a lookup for repeated paths', async () => {
        const pending: Array<(value: { path: string; kind: null; relative: null }) => void> = [];
        const resolve = vi.spyOn(store.transport, 'resolvePath').mockImplementation(
            () =>
                new Promise(done => {
                    pending.push(done);
                })
        );
        await act(async () => {
            root.render(
                <RootStoreProvider value={store}>
                    <StreamdownInlineCode>/tmp/queue one.txt</StreamdownInlineCode>
                    <StreamdownInlineCode>/tmp/queue one.txt</StreamdownInlineCode>
                    <StreamdownInlineCode>/tmp/queue two.txt</StreamdownInlineCode>
                    <StreamdownInlineCode>/tmp/queue three.txt</StreamdownInlineCode>
                    <StreamdownInlineCode>/tmp/queue four.txt</StreamdownInlineCode>
                    <StreamdownInlineCode>/tmp/queue five.txt</StreamdownInlineCode>
                </RootStoreProvider>
            );
            await new Promise(done => setTimeout(done, 30));
        });
        expect(resolve).toHaveBeenCalledTimes(4);
        await act(async () => {
            pending[0]!({ path: '/tmp/queue one.txt', kind: null, relative: null });
            await new Promise(done => setTimeout(done, 30));
        });
        expect(resolve).toHaveBeenCalledTimes(5);
        await act(async () => {
            for (const finish of pending.slice(1)) finish({ path: '/unused', kind: null, relative: null });
        });
    });
    it('retries candidates excluded by the queue limit once capacity becomes available', async () => {
        vi.useFakeTimers();
        const blocked: Array<() => void> = [];
        const resolve = vi.spyOn(store.transport, 'resolvePath').mockImplementation((_project, _place, path) => {
            if (!path.includes(' ')) return Promise.resolve({ path, kind: null, relative: null });
            if (blocked.length < 4) {
                return new Promise(done => {
                    blocked.push(() => done({ path, kind: 'file', relative: null }));
                });
            }
            return Promise.resolve({ path, kind: 'file', relative: null });
        });
        await act(async () => {
            root.render(
                <RootStoreProvider value={store}>
                    {Array.from({ length: 70 }, (_, index) => (
                        <StreamdownInlineCode key={index}>{`/tmp/queue item ${index}.txt`}</StreamdownInlineCode>
                    ))}
                </RootStoreProvider>
            );
        });
        expect(resolve).toHaveBeenCalledTimes(4);
        await act(async () => {
            blocked.forEach(finish => finish());
            await vi.advanceTimersByTimeAsync(500);
        });
        expect(Array.from(container.querySelectorAll('[data-testid="file-chip"]')).at(-1)?.textContent).toBe(
            '/tmp/queue item 69.txt'
        );
        expect(container.querySelectorAll('[data-testid="file-chip"]')).toHaveLength(70);
    });

    it('allows queued paths to progress after stalled lookups time out', async () => {
        vi.useFakeTimers();
        const resolve = vi
            .spyOn(store.transport, 'resolvePath')
            .mockImplementation((_project, _place, path) =>
                path === '/tmp/timeout fifth.txt'
                    ? Promise.resolve({ path, kind: 'file', relative: null })
                    : path === '/tmp/timeout'
                      ? Promise.resolve({ path, kind: null, relative: null })
                      : new Promise(() => {})
            );
        await act(async () => {
            root.render(
                <RootStoreProvider value={store}>
                    <StreamdownInlineCode>/tmp/timeout first.txt</StreamdownInlineCode>
                    <StreamdownInlineCode>/tmp/timeout second.txt</StreamdownInlineCode>
                    <StreamdownInlineCode>/tmp/timeout third.txt</StreamdownInlineCode>
                    <StreamdownInlineCode>/tmp/timeout fourth.txt</StreamdownInlineCode>
                    <StreamdownInlineCode>/tmp/timeout fifth.txt</StreamdownInlineCode>
                </RootStoreProvider>
            );
        });
        expect(resolve).toHaveBeenCalledTimes(4);
        await act(async () => {
            await vi.advanceTimersByTimeAsync(5100);
        });
        expect(resolve).toHaveBeenCalledWith(
            FIXTURE_PROJECT_ID,
            expect.anything(),
            '/tmp/timeout fifth.txt',
            expect.any(AbortSignal)
        );
        expect(container.querySelector('[data-testid="file-chip"]')?.textContent).toBe('/tmp/timeout fifth.txt');
        expect(container.querySelectorAll('code')).toHaveLength(4);
    });
    it('cancels a shared lookup only after its last consumer unmounts', async () => {
        let signal: AbortSignal | undefined;
        const resolve = vi
            .spyOn(store.transport, 'resolvePath')
            .mockImplementation((_project, _place, _path, requestSignal) => {
                signal = requestSignal;
                return new Promise(() => {});
            });
        const code = (id: number) => <StreamdownInlineCode key={id}>/tmp/shared example.txt</StreamdownInlineCode>;
        await act(async () => {
            root.render(
                <RootStoreProvider value={store}>
                    {code(1)}
                    {code(2)}
                </RootStoreProvider>
            );
        });
        expect(resolve).toHaveBeenCalledTimes(1);
        expect(signal?.aborted).toBe(false);
        await act(async () => {
            root.render(<RootStoreProvider value={store}>{code(2)}</RootStoreProvider>);
        });
        expect(signal?.aborted).toBe(false);
        await act(async () => {
            root.render(<RootStoreProvider value={store} />);
        });
        expect(signal?.aborted).toBe(true);
    });
    it('starts a new lookup when the same path is remounted immediately after cancellation', async () => {
        let reads = 0;
        vi.spyOn(store.transport, 'resolvePath').mockImplementation((_project, _place, path) => {
            if (path === '/tmp/remounted example.txt' && ++reads === 1) return new Promise(() => {});
            return Promise.resolve({
                path,
                kind: path === '/tmp/remounted example.txt' ? 'file' : null,
                relative: null,
            });
        });
        act(() =>
            root.render(
                <RootStoreProvider value={store}>
                    <StreamdownInlineCode>/tmp/remounted example.txt</StreamdownInlineCode>
                </RootStoreProvider>
            )
        );
        await act(async () => {
            await Promise.resolve();
        });
        act(() => root.render(<RootStoreProvider value={store} />));
        act(() =>
            root.render(
                <RootStoreProvider value={store}>
                    <StreamdownInlineCode>/tmp/remounted example.txt</StreamdownInlineCode>
                </RootStoreProvider>
            )
        );
        await act(async () => {
            await new Promise(done => setTimeout(done, 30));
        });
        expect(container.querySelector('[data-testid="file-chip"]')?.textContent).toBe('/tmp/remounted example.txt');
    });
});
