// @vitest-environment happy-dom
import { installLongPressContextMenu } from '@clowdy/components/Popover';
import { classifyBackendWorkspaceRoute } from '@clowdy/protocol';
import { runInAction } from 'mobx';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    createFixtureData,
    FIXTURE_PROJECT_ID,
    FIXTURE_WORKSPACE_CHAT_ID,
    withFixtureWorkspace,
} from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { openInFiles } from '../../features/files/openInFiles';
import { homeFolder } from '../../shared/homeFolder';
import { RootStore, RootStoreProvider } from '../../stores';
import { Markdown } from '../Markdown';
import { FileChip } from './FileChip';

const toasts = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));

vi.mock('@clowdy/components/Toast', () => ({ toast: toasts }));
// A path is a file on the disk unless a test says the disk has nothing there.
vi.mock('../../features/files/openInFiles', () => ({
    openInFiles: vi.fn(async () => true),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The Car Rental project's only folder: a GitHub repository on `main` in the fixture's git.
const FOLDER = { id: 'fld_car_rental', path: '/Users/dev/car-rental' };
const WORKTREE = {
    id: 'wks_chat',
    folderId: FOLDER.id,
    path: '/Users/dev/Clowdy/workspaces/car-rental/checkout',
    managed: true,
    ready: true,
};

let container: HTMLDivElement;
let root: Root;
let store: RootStore;
const writeText = vi.fn(() => Promise.resolve());

const settle = () =>
    act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
    });
const draw = async (path: string) => {
    act(() =>
        root.render(
            <RootStoreProvider value={store}>
                <FileChip path={path} />
            </RootStoreProvider>
        )
    );
    await settle();
};
const chip = () => container.querySelector('button')!;
const press = () => act(async () => chip().click());
const rightClick = () =>
    act(
        async () =>
            void chip().dispatchEvent(
                new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 12, clientY: 8 })
            )
    );
const items = () => [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].map(row => row.textContent);
const item = (text: string) =>
    [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(row => row.textContent === text)!;
// What leaves the app is in a submenu of the menu, opened by pressing its row.
const MENU = ['Open in Files', 'Copy path', 'Copy relative path', 'Open in…'];
const pressRow = (target: HTMLElement) =>
    act(async () => {
        target.dispatchEvent(
            new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
        );
        target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        target.dispatchEvent(
            new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
        );
        target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        target.click();
    });
const openGitHub = async () => {
    await pressRow(item('Open in…'));
    await pressRow(item('Open in GitHub'));
};

beforeEach(async () => {
    writeText.mockClear();
    vi.mocked(openInFiles).mockClear();
    vi.mocked(openInFiles).mockResolvedValue(true);
    toasts.success.mockClear();
    toasts.error.mockClear();
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    store = new RootStore(new FixtureTransport());
    await store.load();
    store.selectProject(FIXTURE_PROJECT_ID);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    store.dispose();
    window.desktop = undefined;
});

describe('FileChip', () => {
    it('shows the name of the file, and names the chip by the whole path', async () => {
        act(() =>
            root.render(
                <RootStoreProvider value={store}>
                    <FileChip path="./src/booking/price.ts" lines="12-20" />
                </RootStoreProvider>
            )
        );

        await settle();
        expect([chip().textContent, chip().getAttribute('aria-label')]).toEqual([
            'price.ts (12-20)',
            'Open src/booking/price.ts',
        ]);
    });

    it('shows the file name before resolving the full path on demand', async () => {
        const resolve = vi.spyOn(store.transport, 'resolvePath');
        resolve.mockResolvedValueOnce({ path: '/elsewhere/db.sql', kind: 'file', relative: null });
        await draw('/elsewhere/db.sql');
        expect(chip().textContent).toBe('db.sql');
        expect(chip().getAttribute('aria-label')).toBe('Open /elsewhere/db.sql');
        expect(resolve).not.toHaveBeenCalled();

        await press();
        expect(resolve).toHaveBeenCalledWith(FIXTURE_PROJECT_ID, { folderId: FOLDER.id }, '/elsewhere/db.sql');
    });

    it.each([
        [`${WORKTREE.path}/src/booking/price.ts`, 'src/booking/price.ts'],
        [`${WORKTREE.path}-other/src/booking/price.ts`, `${WORKTREE.path}-other/src/booking/price.ts`],
        [`${WORKTREE.path}/../other/price.ts`, `${WORKTREE.path}/../other/price.ts`],
        [`${FOLDER.path}/src/booking/price.ts`, `${FOLDER.path}/src/booking/price.ts`],
    ])('shows the path %s in the tooltip relative to the chat worktree when possible', async (path, tooltip) => {
        const project = store.selectedProject!;
        const chat = project.chats.get('c-1')!;
        runInAction(() => project.chats.set(chat.id, { ...chat, workspace: WORKTREE }));
        store.projectUi(project.id).openChat(chat.id);

        await draw(path);
        await act(async () => {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
            chip().focus();
        });

        expect(chip().textContent).toBe('price.ts');
        expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(tooltip);
    });

    it.each([
        ['~/Clowdy/projects/work/infra', '~/Clowdy/projects/work/infra'],
        ['/Users/dev/other/notes.md', '~/other/notes.md'],
        ['/tmp/report.pdf', '/tmp/report.pdf'],
        ['../other/price.ts', '../other/price.ts'],
        [`${FOLDER.path}/src/booking/price.ts`, 'price.ts'],
        ['~/car-rental/src/booking/price.ts', 'price.ts'],
        ['./src/booking/price.ts', 'price.ts'],
    ])('shows %s written in a message as %s', async (path, shown) => {
        homeFolder.setFor(store.transportFor({ projectId: FIXTURE_PROJECT_ID }), '/Users/dev');
        act(() =>
            root.render(
                <RootStoreProvider value={store}>
                    <Markdown text={`See \`${path}\`.`} />
                </RootStoreProvider>
            )
        );
        await settle();

        expect(container.querySelector('[data-streamdown="inline-code-chip"]')?.textContent).toBe(shown);
    });

    it('opens the menu of a path outside the checkout when its text is pressed', async () => {
        vi.spyOn(store.transport, 'resolvePath').mockResolvedValue({
            path: '/tmp/report.pdf',
            kind: 'file',
            relative: null,
        });
        act(() =>
            root.render(
                <RootStoreProvider value={store}>
                    <Markdown text="See `/tmp/report.pdf`." />
                </RootStoreProvider>
            )
        );
        await settle();
        await act(async () =>
            container.querySelector<HTMLElement>('[data-streamdown="inline-code"][role="button"]')!.click()
        );
        await settle();

        expect(openInFiles).not.toHaveBeenCalled();
        expect(items()).toContain('Copy path');
    });

    it('opens the file in the Files tab when it is pressed, and shows no menu', async () => {
        await draw('./src/booking/price.ts');
        await press();

        expect(openInFiles).toHaveBeenCalledExactlyOnceWith(
            store,
            FIXTURE_PROJECT_ID,
            { folder: FOLDER },
            'src/booking/price.ts'
        );
        expect(items()).toEqual([]);
        expect(writeText).not.toHaveBeenCalled();
    });

    it('opens a relative Markdown link at the first cited line in the chat worktree', async () => {
        store.dispose();
        store = new RootStore(new FixtureTransport({ data: withFixtureWorkspace(createFixtureData()) }));
        await store.load();
        store.selectProject(FIXTURE_PROJECT_ID);
        const project = store.selectedProject!;
        const chat = project.chats.get(FIXTURE_WORKSPACE_CHAT_ID)!;
        store.projectUi(project.id).openChat(chat.id);

        act(() =>
            root.render(
                <RootStoreProvider value={store}>
                    <Markdown text="[Price](src/booking/price.ts:12-20)" />
                </RootStoreProvider>
            )
        );
        await press();

        expect(openInFiles).toHaveBeenCalledExactlyOnceWith(
            store,
            FIXTURE_PROJECT_ID,
            { folder: FOLDER, workspace: chat.workspace },
            'src/booking/price.ts',
            { selection: { from: { line: 12, column: 1 } } }
        );
    });

    it.each([
        { name: 'inside a remote checkout', suffix: '/src/booking/price.ts', relative: 'src/booking/price.ts' },
        { name: 'to the remote checkout itself', suffix: '', relative: '' },
        { name: 'to the remote checkout with a trailing slash', suffix: '/', relative: '' },
    ])('opens an absolute link $name without issuing a rooted request', async ({ suffix, relative }) => {
        store.dispose();
        const transport = Object.assign(new FixtureTransport({ data: withFixtureWorkspace(createFixtureData()) }), {
            isLocal: false,
        });
        const resolve = transport.resolvePath.bind(transport);
        vi.spyOn(transport, 'resolvePath').mockImplementation((projectId, place, path) => {
            const query = new URLSearchParams({ folderId: place.folderId, workspaceId: place.workspaceId!, path });
            if (!classifyBackendWorkspaceRoute('GET', `/v1/projects/${projectId}/path/resolve?${query}`, 'http'))
                throw new Error('Unsupported workspace path');
            return resolve(projectId, place, path);
        });
        store = new RootStore(transport);
        await store.load();
        store.selectProject(FIXTURE_PROJECT_ID);
        const chat = store.selectedProject!.chats.get(FIXTURE_WORKSPACE_CHAT_ID)!;
        store.projectUi(FIXTURE_PROJECT_ID).openChat(chat.id);
        await draw(`${chat.workspace!.path}${suffix}`);
        await press();

        expect(openInFiles).toHaveBeenCalledExactlyOnceWith(
            store,
            FIXTURE_PROJECT_ID,
            { folder: FOLDER, workspace: chat.workspace },
            relative
        );
    });

    it('asks whether a web page opens in the Files tab or in the Browser tab, and opens it in the one chosen', async () => {
        const command = vi.fn(async () => undefined);
        (window as { desktop?: unknown }).desktop = { browser: { command } };
        vi.spyOn(store.transport, 'resolvePath').mockResolvedValue({
            path: '/Users/dev/car-rental/lab/style-picker.html',
            kind: 'file',
            relative: 'lab/style-picker.html',
        });
        await draw('lab/style-picker.html');
        await press();
        await settle();

        expect(items()).toEqual(['Open in Files', 'Open in Browser']);
        expect(openInFiles).not.toHaveBeenCalled();

        await pressRow(item('Open in Browser'));

        expect(command).toHaveBeenCalledExactlyOnceWith({
            type: 'new',
            url: 'file:///Users/dev/car-rental/lab/style-picker.html',
        });
        expect(openInFiles).not.toHaveBeenCalled();
        expect(store.ui.forProject(FIXTURE_PROJECT_ID).sidePanelTab).toBe('browser');

        await press();
        await settle();
        await pressRow(item('Open in Files'));

        expect(openInFiles).toHaveBeenCalledExactlyOnceWith(
            store,
            FIXTURE_PROJECT_ID,
            { folder: FOLDER },
            'lab/style-picker.html'
        );
    });

    it('opens a web page in the Files tab at once where there is no browser, and any other file at once', async () => {
        const resolve = vi.spyOn(store.transport, 'resolvePath').mockResolvedValue({
            path: '/Users/dev/car-rental/lab/style-picker.html',
            kind: 'file',
            relative: 'lab/style-picker.html',
        });
        await draw('lab/style-picker.html');
        await press();

        expect(openInFiles).toHaveBeenCalledExactlyOnceWith(
            store,
            FIXTURE_PROJECT_ID,
            { folder: FOLDER },
            'lab/style-picker.html'
        );
        expect(items()).toEqual([]);

        vi.mocked(openInFiles).mockClear();
        (window as { desktop?: unknown }).desktop = { browser: { command: vi.fn() } };
        resolve.mockResolvedValue({
            path: '/Users/dev/car-rental/lab/style-picker.ts',
            kind: 'file',
            relative: 'lab/style-picker.ts',
        });
        await draw('lab/style-picker.ts');
        await press();

        expect(openInFiles).toHaveBeenCalledOnce();
        expect(items()).toEqual([]);
    });

    it('opens an absolute path that is in a folder of the project the same way, by its place in the folder', async () => {
        await draw('/Users/dev/car-rental/src/booking/price.ts');
        await press();

        expect(openInFiles).toHaveBeenCalledExactlyOnceWith(
            store,
            FIXTURE_PROJECT_ID,
            { folder: FOLDER },
            'src/booking/price.ts'
        );
    });

    it('opens a home-prefixed path inside the current tree', async () => {
        await draw('~/car-rental/src/booking/price.ts');
        await press();

        expect(openInFiles).toHaveBeenCalledExactlyOnceWith(
            store,
            FIXTURE_PROJECT_ID,
            { folder: FOLDER },
            'src/booking/price.ts'
        );
    });

    it('does not claim a path is missing when resolution fails', async () => {
        vi.spyOn(store.transport, 'resolvePath').mockRejectedValue(new Error('permission denied'));
        await draw('/protected/file');
        await press();
        await settle();

        expect(document.body.querySelector('[role="menu"] header')?.textContent).toBe('Not available in this view');
        expect(items()).toEqual(['Copy path']);
        expect(openInFiles).not.toHaveBeenCalled();
    });

    it('opens the menu of the path where the pointer is when the file is there but cannot be opened', async () => {
        vi.mocked(openInFiles).mockResolvedValue(false);
        await draw('src/booking/price.ts');
        await press();
        await settle();

        expect(items()).toEqual(MENU);
    });

    it('says the file does not exist, with the copies of its path and nothing else, when the disk has nothing there', async () => {
        vi.mocked(openInFiles).mockResolvedValue(false);
        await draw('src/gone.ts');
        await press();
        await settle();

        expect(document.body.querySelector('[role="menu"] header')?.textContent).toBe("This file doesn't exist");
        expect(items()).toEqual(['Copy path']);

        await act(async () => item('Copy path').click());

        expect(writeText).toHaveBeenCalledExactlyOnceWith('/Users/dev/car-rental/src/gone.ts');
    });

    describe('a file that is not where the message wrote it', () => {
        const OPENED = 'apps/web/src/Price.tsx';
        const match = (path: string) => ({ folderId: FOLDER.id, path });
        const search = (...paths: string[]) => {
            const resolve = store.transport.resolvePath.bind(store.transport);
            vi.spyOn(store.transport, 'resolvePath').mockImplementation((project, place, path) =>
                paths.includes(path)
                    ? Promise.resolve({ path: `${FOLDER.path}/${path}`, kind: 'file', relative: path })
                    : resolve(project, place, path)
            );
            return vi.spyOn(store.transport, 'getProjectFiles').mockResolvedValue(paths.map(match));
        };
        // Only the file the search found is on the disk: the written path is not.
        const gone = (...found: string[]) =>
            vi
                .mocked(openInFiles)
                .mockImplementation(async (_root, _project, _place, relative) => found.includes(relative));

        const changes = (...paths: string[]) =>
            vi.spyOn(store.transport, 'getGitChanges').mockResolvedValue({
                isRepository: true,
                scope: 'all',
                files: paths.map(path => ({ path, kind: 'modified', revision: 'revision' })),
                fileCount: paths.length,
                additions: 0,
                deletions: 0,
                statsComplete: true,
            });

        it('opens a changed file ahead of other files with the same name', async () => {
            search('old/plan.md', 'new/plan.md');
            changes('new/plan.md');
            gone('old/plan.md', 'new/plan.md');
            await draw('plan.md');
            await press();
            await settle();

            expect(openInFiles).toHaveBeenLastCalledWith(store, FIXTURE_PROJECT_ID, { folder: FOLDER }, 'new/plan.md');
        });

        it('finds a path suffix when it is not at the project root', async () => {
            search('docs/feature/plan.md', 'docs/other/plan.md');
            changes();
            gone('docs/feature/plan.md');
            await draw('feature/plan.md');
            await press();
            await settle();

            expect(openInFiles).toHaveBeenLastCalledWith(
                store,
                FIXTURE_PROJECT_ID,
                { folder: FOLDER },
                'docs/feature/plan.md'
            );
        });

        it('offers a choice when several changed files match', async () => {
            search('a/plan.md', 'b/plan.md');
            changes('a/plan.md', 'b/plan.md');
            await draw('plan.md');
            await press();
            await settle();

            expect(items()).toEqual(['a/plan.md', 'b/plan.md']);
            expect(openInFiles).not.toHaveBeenCalled();
        });

        it('searches project files when the Git comparison cannot be read', async () => {
            search('docs/plan.md');
            vi.spyOn(store.transport, 'getGitChanges').mockRejectedValue(new Error('unavailable'));
            gone('docs/plan.md');
            await draw('plan.md');
            await press();
            await settle();

            expect(openInFiles).toHaveBeenLastCalledWith(store, FIXTURE_PROJECT_ID, { folder: FOLDER }, 'docs/plan.md');
        });

        it('does not guess from an incomplete list of project files', async () => {
            search('docs/plan.md', ...Array.from({ length: 99 }, (_, index) => `other/plan.md.backup${index}`));
            changes();
            await draw('plan.md');
            await press();
            await settle();

            expect(openInFiles).not.toHaveBeenCalled();
            expect(document.body.querySelector('[role="menu"] header')?.textContent).toBe('Not available in this view');
        });

        it('does not prioritize an incomplete Git comparison', async () => {
            search('old/plan.md', 'new/plan.md');
            vi.spyOn(store.transport, 'getGitChanges').mockResolvedValue({
                isRepository: true,
                scope: 'all',
                files: [{ path: 'new/plan.md', kind: 'modified', revision: 'revision' }],
                fileCount: 501,
                additions: 0,
                deletions: 0,
                statsComplete: true,
                truncated: true,
            });
            await draw('plan.md');
            await press();
            await settle();

            expect(items()).toEqual(['old/plan.md', 'new/plan.md']);
            expect(openInFiles).not.toHaveBeenCalled();
        });

        it('opens the one file that ends with a bare name on a press, with no menu and no toast', async () => {
            const find = search(OPENED);
            gone(OPENED);
            await draw('Price.tsx');
            await press();
            await settle();

            expect(find).toHaveBeenCalledWith(FIXTURE_PROJECT_ID, 'Price.tsx', 100, undefined);
            expect(openInFiles).toHaveBeenLastCalledWith(store, FIXTURE_PROJECT_ID, { folder: FOLDER }, OPENED);
            expect(items()).toEqual([]);
            expect(toasts.error).not.toHaveBeenCalled();
        });

        it('offers an external action when a matching symlink resolves outside the tree', async () => {
            const openPath = vi.fn(async () => undefined);
            window.desktop = {
                getOpenApps: async () => ({
                    editors: [],
                    terminals: [],
                    fileManagers: [{ id: 'finder', name: 'Finder' }],
                }),
                openPath,
            } as unknown as typeof window.desktop;
            vi.spyOn(store.transport, 'getProjectFiles').mockResolvedValue([match('link/Price.tsx')]);
            const resolve = store.transport.resolvePath.bind(store.transport);
            vi.spyOn(store.transport, 'resolvePath').mockImplementation((project, place, path) =>
                path === 'link/Price.tsx'
                    ? Promise.resolve({ path: `${FOLDER.path}/link/Price.tsx`, kind: 'file', relative: null })
                    : resolve(project, place, path)
            );

            await draw('Price.tsx');
            await press();
            await settle();
            expect(openInFiles).not.toHaveBeenCalled();
            await pressRow(item('Open in…'));
            await pressRow(item('Show in Finder'));

            expect(openPath).toHaveBeenCalledExactlyOnceWith(`${FOLDER.path}/link/Price.tsx`, {
                kind: 'fileManager',
                id: 'finder',
            });
            expect(openInFiles).not.toHaveBeenCalled();
        });

        it('matches by whole names of folders and lets the case of the name go', async () => {
            search('apps/web/src/Price.tsx', 'apps/web/src/MyPrice.tsx', 'apps/web/src/price.tsx.bak', 'Price.tsx');
            gone('apps/web/src/Price.tsx');
            await draw('price.tsx');
            await press();
            await settle();

            expect(openInFiles).toHaveBeenLastCalledWith(store, FIXTURE_PROJECT_ID, { folder: FOLDER }, OPENED);
        });

        it('lists the files on a press when several end with the name, and opens the one that is pressed', async () => {
            search('src/a/index.ts', 'src/b/index.ts');
            gone('src/a/index.ts', 'src/b/index.ts');
            await draw('index.ts');
            await press();
            await settle();

            expect(document.body.querySelector('[role="menu"] header')?.textContent).toBe('Several files match');
            expect(items()).toEqual(['src/a/index.ts', 'src/b/index.ts']);
            expect(toasts.error).not.toHaveBeenCalled();

            await act(async () => item('src/b/index.ts').click());

            expect(openInFiles).toHaveBeenLastCalledWith(
                store,
                FIXTURE_PROJECT_ID,
                { folder: FOLDER },
                'src/b/index.ts'
            );
        });

        it('lists the first ten of a longer list', async () => {
            const many = Array.from({ length: 14 }, (_, index) => `pkg${index}/index.ts`);

            search(...many);
            await draw('index.ts');
            await rightClick();
            await settle();

            expect(items()).toEqual(many.slice(0, 10));
        });

        it('gives the menu of a file to the one file found, on a right-click, with its own path to copy', async () => {
            search(OPENED);
            await draw('Price.tsx');
            await rightClick();
            await settle();

            expect(items()).toEqual(MENU);

            await act(async () => item('Copy path').click());

            expect(writeText).toHaveBeenLastCalledWith(`${FOLDER.path}/${OPENED}`);
            expect(writeText).toHaveBeenCalledTimes(1);
        });

        it('says it is looking while the search is out, then that there is no such file when nothing ends with the name', async () => {
            let answer: (paths: Array<{ folderId: string; path: string }>) => void = () => undefined;

            vi.spyOn(store.transport, 'getProjectFiles').mockReturnValue(
                new Promise(resolve => {
                    answer = resolve as typeof answer;
                })
            );
            await draw('Gone.tsx');
            await rightClick();
            await settle();

            expect(document.body.querySelector('[role="menu"] header')?.textContent).toBe('Looking for this file');

            await act(async () => answer([]));
            await settle();

            expect(document.body.querySelector('[role="menu"] header')?.textContent).toBe("This file doesn't exist");
            expect(items()).toEqual(['Copy path', 'Copy relative path']);
        });

        it('reports an unavailable search without claiming the file is absent', async () => {
            vi.spyOn(store.transport, 'getProjectFiles').mockRejectedValue(new Error('no daemon'));
            vi.mocked(openInFiles).mockResolvedValue(false);
            await draw('Gone.tsx');
            await press();
            await settle();

            expect(document.body.querySelector('[role="menu"] header')?.textContent).toBe('Not available in this view');
        });

        it('does not look for a folder, nor in another folder of the project', async () => {
            const find = search(OPENED);

            vi.mocked(openInFiles).mockResolvedValue(false);
            await draw('markdown/');
            await press();
            await settle();

            expect(find).not.toHaveBeenCalled();
            expect(document.body.querySelector('[role="menu"] header')?.textContent).toBe("This folder doesn't exist");
        });

        it('leaves a file found in another folder out', async () => {
            vi.spyOn(store.transport, 'getProjectFiles').mockResolvedValue([
                { folderId: 'fld_other', path: 'src/Price.tsx' },
            ]);
            vi.mocked(openInFiles).mockResolvedValue(false);
            await draw('Price.tsx');
            await press();
            await settle();

            expect(openInFiles).not.toHaveBeenCalled();
            expect(document.body.querySelector('[role="menu"] header')?.textContent).toBe("This file doesn't exist");
        });
    });

    it('says a missing folder does not exist', async () => {
        await draw('src/missing/');
        await rightClick();
        await settle();

        expect(document.body.querySelector('[role="menu"] header')?.textContent).toBe("This folder doesn't exist");
        expect(items()).toEqual(['Copy path']);
    });

    it('opens the menu on a right-click: Files, GitHub on the branch that is checked out, and the two copies', async () => {
        const open = vi.spyOn(window, 'open').mockReturnValue(null);

        await draw('src/booking/price.ts');
        await rightClick();
        await settle();

        expect(openInFiles).not.toHaveBeenCalled();
        expect(items()).toEqual(MENU);

        await openGitHub();

        expect(open).toHaveBeenCalledExactlyOnceWith(
            'https://github.com/acme/car-rental/blob/main/src/booking/price.ts',
            '_blank',
            'noopener'
        );
        open.mockRestore();
    });

    it('has Open in Terminal for a folder, and not for a file', async () => {
        await draw('src/booking/');
        await rightClick();
        await settle();

        expect(items()).toEqual(['Open in Files', 'Open in Terminal', 'Copy path', 'Copy relative path', 'Open in…']);
    });

    it('opens the menu on a click with ⌘ or Ctrl held, in place of opening the file', async () => {
        await draw('src/booking/price.ts');
        await act(
            async () =>
                void chip().dispatchEvent(
                    new MouseEvent('click', {
                        bubbles: true,
                        cancelable: true,
                        metaKey: true,
                        clientX: 12,
                        clientY: 8,
                    })
                )
        );
        await settle();

        expect(openInFiles).not.toHaveBeenCalled();
        expect(items()).toEqual(MENU);

        await act(async () => item('Copy path').click());
        await act(
            async () =>
                void chip().dispatchEvent(
                    new MouseEvent('click', {
                        bubbles: true,
                        cancelable: true,
                        ctrlKey: true,
                        clientX: 12,
                        clientY: 8,
                    })
                )
        );
        await settle();

        expect(openInFiles).not.toHaveBeenCalled();
        expect(items()).toContain('Copy relative path');
    });

    it('opens the menu on a long touch, and the release does not open the file', async () => {
        await draw('src/booking/price.ts');
        // What the window installs once: a long touch is sent to the chip as a right-click.
        const uninstall = installLongPressContextMenu(document);

        vi.useFakeTimers();

        try {
            const touch = (type: string) =>
                act(() => {
                    const event = new Event(type, { bubbles: true, cancelable: true });

                    Object.assign(event, {
                        pointerType: 'touch',
                        isPrimary: true,
                        pointerId: 1,
                        clientX: 12,
                        clientY: 8,
                    });
                    chip().dispatchEvent(event);
                });

            await touch('pointerdown');
            await act(async () => void vi.advanceTimersByTime(500));
            await touch('pointerup');
        } finally {
            vi.useRealTimers();
        }

        // The click that comes with the release is swallowed: the file is not opened.
        await press();
        await settle();

        uninstall();

        expect(openInFiles).not.toHaveBeenCalled();
        expect(items()).toEqual(MENU);
    });

    it('takes a path with no trailing slash for the folder it is on the disk: the page of GitHub is its tree', async () => {
        const open = vi.spyOn(window, 'open').mockReturnValue(null);
        await draw('src/booking');
        await rightClick();
        await settle();
        await openGitHub();
        expect(open).toHaveBeenCalledExactlyOnceWith(
            'https://github.com/acme/car-rental/tree/main/src/booking',
            '_blank',
            'noopener'
        );
        open.mockRestore();
    });

    it('copies the path, absolute or relative, from the menu', async () => {
        await draw('src/booking/price.ts');
        await rightClick();
        await settle();
        await act(async () => item('Copy path').click());

        expect(writeText).toHaveBeenLastCalledWith('/Users/dev/car-rental/src/booking/price.ts');

        await rightClick();
        await settle();
        await act(async () => item('Copy relative path').click());

        expect(writeText).toHaveBeenLastCalledWith('src/booking/price.ts');
    });

    it('offers only the copy of the path for a path in no folder of the project, and opens that menu on a press', async () => {
        await draw('/Users/me/elsewhere/a.ts');
        await press();
        await settle();

        expect(openInFiles).not.toHaveBeenCalled();
        expect(items()).toEqual(['Copy path']);

        await act(async () => item('Copy path').click());

        expect(writeText).toHaveBeenCalledExactlyOnceWith('/Users/me/elsewhere/a.ts');
    });

    describe('in no folder of the project, in the desktop app', () => {
        const openPath = vi.fn(async () => undefined);
        const drawWithApps = async (path: string) => {
            window.desktop = {
                getOpenApps: async () => ({
                    editors: [{ id: 'cursor', name: 'Cursor' }],
                    terminals: [{ id: 'ghostty', name: 'Ghostty' }],
                    fileManagers: [{ id: 'finder', name: 'Finder' }],
                }),
                openPath,
            } as unknown as typeof window.desktop;
            const resolved = path.startsWith('~/')
                ? `/Users/dev/${path.slice(2)}`
                : path.startsWith('../')
                  ? `/Users/dev/${path.slice(3)}`
                  : path.replace(/\/$/, '');
            vi.spyOn(store.transport, 'resolvePath').mockResolvedValue({
                path: resolved,
                kind: path.endsWith('/') ? 'directory' : 'file',
                relative: null,
            });
            await draw(path);
            await press();
            await settle();
        };
        const submenu = () =>
            [...document.body.querySelectorAll<HTMLElement>('[aria-label="Open in"] [role="menuitem"]')].map(
                row => row.textContent
            );

        beforeEach(() => openPath.mockClear());

        it('shows a file in the file manager, which is what the chip of a file outside the project is for', async () => {
            await drawWithApps('/tmp/qc-shots/inset-panel.png');

            expect(items()).toEqual(['Copy path', 'Open in…']);

            await pressRow(item('Open in…'));

            expect(submenu()).toEqual(['Open in Cursor', 'Show in Finder']);

            await pressRow(item('Show in Finder'));

            expect(openPath).toHaveBeenCalledExactlyOnceWith('/tmp/qc-shots/inset-panel.png', {
                kind: 'fileManager',
                id: 'finder',
            });
            expect(openInFiles).not.toHaveBeenCalled();
        });

        it('reveals a home path in the file manager', async () => {
            await drawWithApps('~/.agents/.skill-lock.json');
            await pressRow(item('Open in…'));
            await pressRow(item('Show in Finder'));

            expect(openPath).toHaveBeenCalledExactlyOnceWith('/Users/dev/.agents/.skill-lock.json', {
                kind: 'fileManager',
                id: 'finder',
            });
            expect(openInFiles).not.toHaveBeenCalled();
        });

        it('opens a folder in the file manager and the terminal program, and has no relative copy or GitHub', async () => {
            await drawWithApps('/tmp/qc-shots/');
            await pressRow(item('Open in…'));

            expect(items().filter(text => text?.startsWith('Copy'))).toEqual(['Copy path']);
            expect(submenu()).toEqual(['Open in Cursor', 'Open in Finder', 'Open in Ghostty']);
        });

        it('offers external actions for a path written from the folder that climbs out of it', async () => {
            await drawWithApps('../elsewhere/a.png');
            await pressRow(item('Open in…'));
            await pressRow(item('Show in Finder'));

            expect(openPath).toHaveBeenCalledExactlyOnceWith('/Users/dev/elsewhere/a.png', {
                kind: 'fileManager',
                id: 'finder',
            });
        });

        it('does not offer local programs for an existing remote path', async () => {
            Object.assign(store.transport, { isLocal: false });
            await drawWithApps('~/.agents/.skill-lock.json');

            expect(openInFiles).not.toHaveBeenCalled();
            expect(openPath).not.toHaveBeenCalled();
            expect(items()).toContain('Copy path');
            expect(items()).toContain('Download');
            expect(items()).not.toContain('Open in…');
            expect(submenu()).not.toContain('Show in Finder');
            expect(submenu()).not.toContain('Open in Cursor');
        });

        it('hides Download for an outside path when the remote daemon does not advertise pathFile', async () => {
            Object.assign(store.transport, {
                isLocal: false,
                capabilities: {
                    localFilesystem: false,
                    localClientTrust: false,
                    healthRequiresAuth: true,
                    protocolHeader: 'x-clowdy-backend-protocol',
                    protocolVersion: 1,
                    pathFile: false,
                },
            });
            await drawWithApps('~/.agents/.skill-lock.json');

            expect(items()).toContain('Copy path');
            expect(items()).not.toContain('Download');
        });
    });
});
