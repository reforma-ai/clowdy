// @vitest-environment happy-dom
import { toast } from '@clowdy/components/Toast';
import { runInAction } from 'mobx';
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import { saveFile } from '../../platform/saveFile';
import { RootStore, RootStoreProvider } from '../../stores';
import { openReference } from '../tasks/taskNav';
import { infoPanelPreferences } from './infoPanelPreferences';
import { chatOutputEntries, displayReferenceIn, SummaryOutputs } from './SummaryOutputs';
import { ComposerBannerVariantContext } from './summaryContext';

import type { ChatImageOutput, ChatOutput, ChatPullRequestItem, ChatTaskLink, TaskReference } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';

vi.mock('@clowdy/components/Toast', () => ({
    toast: { error: vi.fn(), success: vi.fn(), progress: vi.fn(() => ({ update: vi.fn(), close: vi.fn() })) },
}));
vi.mock('../../platform/saveFile', () => ({
    saveFile: vi.fn(async () => undefined),
}));
vi.mock('../tasks/taskNav', async importOriginal => ({
    ...(await importOriginal<typeof import('../tasks/taskNav')>()),
    openReference: vi.fn(async () => true),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const plan: TaskReference = { folderId: 'fld', path: 'docs/plan.md' };
const report: TaskReference = { kind: 'url', url: 'https://example.com/report' };
const request: TaskReference = { kind: 'url', url: 'https://github.com/acme/app/pull/7/' };
const own = (output: TaskReference, more: Partial<ChatOutput> = {}): ChatOutput => ({
    id: 'cho',
    projectId: 'prj',
    chatId: 'c',
    output,
    createdAt: 0,
    ...more,
});

describe('chatOutputEntries', () => {
    it('lists the outputs of the chat, then those of its tasks, each once', () => {
        const entries = chatOutputEntries(
            [own(plan)],
            [
                { id: 't1', key: 'CLO-1', title: 'First task', references: [plan, report] },
                { id: 't2', key: 'CLO-2', title: 'Second task', references: [report] },
            ],
            () => false
        );

        expect(entries.map(({ reference, task, own: held }) => [reference, task?.key, held !== undefined])).toEqual([
            [plan, undefined, true],
            [report, 'CLO-1', false],
        ]);
    });

    it('leaves out a pull request of a task only when Source control lists it', () => {
        const tasks = [{ id: 't1', key: 'CLO-1', title: 'First task', references: [request] }];

        expect(chatOutputEntries([], tasks, url => url === 'https://github.com/acme/app/pull/7')).toEqual([]);
        expect(chatOutputEntries([], tasks, () => false)).toHaveLength(1);
    });

    it('names a thread by the title it has now, or the one it had when it is not loaded', () => {
        const output = own(plan, { sourceChatId: 'thread', sourceTitle: 'Old name' });

        expect(
            chatOutputEntries(
                [output],
                [],
                () => false,
                () => 'New name'
            )[0]!.origin
        ).toBe('New name');
        expect(chatOutputEntries([output], [], () => false)[0]!.origin).toBe('Old name');
    });
});

describe('displayReferenceIn', () => {
    it('gives the files of backend tasks the same folder of this device, and keeps one it does not have', () => {
        const folders = new Map([['bf_app', { id: 'fld', path: '/work/app' }]]);
        const display = displayReferenceIn('fld', folders);

        expect(display({ folderId: 'bf_app', path: 'docs/plan.md' })).toEqual(plan);
        expect(display({ folderId: 'default', path: 'docs/plan.md' })).toEqual(plan);
        expect(display({ folderId: 'bf_docs', path: 'a.md' })).toEqual({ folderId: 'bf_docs', path: 'a.md' });
        expect(display(report)).toBe(report);
    });
});

describe('SummaryOutputs', () => {
    let container: HTMLDivElement;
    let reactRoot: Root;
    let root: RootStore;
    let transport: FixtureTransport;

    // The test build has no MobX observer plugin, so what reads the store is made an observer here.
    const Group = observer(function Group({ chatId }: { chatId: string }) {
        return (
            <ComposerBannerVariantContext value="popover">
                <SummaryOutputs chat={root.selectedProject!.chats.get(chatId)!} />
            </ComposerBannerVariantContext>
        );
    });
    const draw = async (chatId: string, overrides: Partial<Transport> = {}) => {
        transport = new FixtureTransport({ data: createFixtureData() });
        root = new RootStore(overrideTransport(transport, overrides));
        await root.load();
        root.selectProject(FIXTURE_PROJECT_ID);
        await act(async () =>
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <Group chatId={chatId} />
                </RootStoreProvider>
            )
        );
        await act(async () => new Promise(resolve => setTimeout(resolve, 0)));
    };
    const rows = () => [...container.querySelectorAll('[role="row"]')];
    const texts = () => rows().map(row => row.textContent);

    beforeEach(() => {
        container = document.createElement('div');
        document.body.append(container);
        reactRoot = createRoot(container);
    });

    afterEach(() => {
        act(() => reactRoot.unmount());
        infoPanelPreferences.setShowTaskOutputs(true);
        root.dispose();
        container.remove();
        vi.clearAllMocks();
    });

    it('lists what the chat and its threads produced, also from a thread', async () => {
        await draw('c-6');
        expect(texts()).toEqual(['README.md', 'Checkout preview', 'refund-tests.mdWrite the refund tests']);

        const top = texts();
        act(() => reactRoot.unmount());
        reactRoot = createRoot(container);
        root.dispose();
        await draw('c-6b');
        expect(texts()).toEqual(top);
    });

    it('opens an output and takes one off', async () => {
        await draw('c-6');
        await act(async () => (rows()[0] as HTMLElement).click());
        expect(vi.mocked(openReference).mock.calls[0]![2]).toEqual({ folderId: 'fld_car_rental', path: 'README.md' });

        const button = container.querySelector<HTMLElement>('button[aria-label="Remove output README.md"]')!;
        await act(async () => button.click());
        expect(texts()).toEqual(['Checkout preview', 'refund-tests.mdWrite the refund tests']);
    });

    it('opens the owning task when its key is pressed and the file when the row is pressed', async () => {
        await draw('c-6');
        const project = root.selectedProject!;
        const task = project.tasks.get('t-24')!;
        const reference = { folderId: 'fld_car_rental', path: '.briefback/weekend-pricing/plan.md' };
        await act(async () =>
            runInAction(() => {
                project.tasks.set(task.id, { ...task, references: [reference] });
                project.chatTaskLinks.set('test', { chatId: 'c-6', taskId: task.id, createdAt: 0 } as ChatTaskLink);
            })
        );
        const button = [...container.querySelectorAll('button')].find(button => button.textContent === task.key)!;
        await act(async () => button.click());
        const ui = root.projectUi(project.id);
        expect(ui.taskId).toBe(task.id);
        expect(ui.sidePanelTab).toBe('tasks');
        expect(openReference).not.toHaveBeenCalled();

        const row = button.closest<HTMLElement>('[role="row"]')!;
        await act(async () => row.click());
        expect(vi.mocked(openReference).mock.calls[0]![2]).toEqual(reference);
    });

    it('can restore outputs when the chat only has outputs from tasks', async () => {
        await draw('c-6', { getChatOutputs: async () => ({ outputs: [] }) });
        const project = root.selectedProject!;
        const task = project.tasks.get('t-24')!;
        await act(async () =>
            runInAction(() => {
                project.tasks.set(task.id, { ...task, references: [plan] });
                project.chatTaskLinks.set('test', { chatId: 'c-6', taskId: task.id });
            })
        );
        const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
        expect(checkbox.checked).toBe(true);
        expect(texts()).toEqual([`plan.md${task.key}`]);

        await act(async () => checkbox.click());
        expect(checkbox.isConnected).toBe(true);
        expect(checkbox.checked).toBe(false);
        expect(texts()).toEqual(['No outputs from this chat']);

        await act(async () => checkbox.click());
        expect(texts()).toEqual([`plan.md${task.key}`]);
    });

    it('keeps an output that could not be taken off and says so', async () => {
        await draw('c-6', { removeChatOutput: () => Promise.reject(new Error('No connection')) });
        const button = container.querySelector<HTMLElement>('button[aria-label="Remove output README.md"]')!;
        await act(async () => button.click());

        expect(texts()).toHaveLength(3);
        expect(toast.error).toHaveBeenCalledOnce();
    });

    it('has no group for a chat without outputs, nor on a device that does not know them', async () => {
        await draw('c-2');
        expect(container.textContent).toBe('');

        act(() => reactRoot.unmount());
        reactRoot = createRoot(container);
        root.dispose();
        await draw('c-6', { getChatOutputs: () => Promise.reject(new Error('Not found')) });
        expect(container.textContent).toBe('');
        expect(toast.error).not.toHaveBeenCalled();
    });

    it("shows a task's pull request when Source control does not, and holds it back until that is known", async () => {
        const link = 'https://github.com/acme/app/pull/7';
        let answer = (_: { items: ChatPullRequestItem[] }) => {};
        await draw('c-6', { getChatPullRequests: () => new Promise(resolve => (answer = resolve)) });
        const project = root.selectedProject!;
        const task = [...project.tasks.values()][0]!;
        await act(async () =>
            runInAction(() => {
                project.tasks.set(task.id, { ...task, references: [{ kind: 'url', url: link }] });
                project.chatTaskLinks.set('test', { chatId: 'c-6', taskId: task.id, createdAt: 0 } as ChatTaskLink);
            })
        );
        const isListed = () => texts().some(text => text?.includes('acme/app'));
        expect(isListed()).toBe(false);

        await act(async () => answer({ items: [{ link: { url: link } } as ChatPullRequestItem] }));
        expect(isListed()).toBe(false);

        try {
            await act(async () => infoPanelPreferences.setShown('changes', false));
            expect(isListed()).toBe(true);
        } finally {
            infoPanelPreferences.setShown('changes', true);
        }
    });

    it('names a pull request by its number and the title it has on its site, and as it was given until then', async () => {
        let answer = (_: { title?: string }) => {};
        const getPullRequestTitle = vi.fn(() => new Promise<{ title?: string }>(resolve => (answer = resolve)));
        const url = 'https://github.com/acme/app/pull/125';
        await draw('c-6', {
            getChatOutputs: async () => ({
                outputs: [own({ kind: 'url', url, title: 'Pull request of next' })],
            }),
            getPullRequestTitle,
        });
        expect(texts()).toEqual(['#125 Pull request of next']);
        expect(getPullRequestTitle).toHaveBeenCalledExactlyOnceWith(FIXTURE_PROJECT_ID, url);

        await act(async () => answer({ title: 'feat: chat outputs' }));
        expect(texts()).toEqual(['#125 feat: chat outputs']);
    });

    it('reads again when the device of the chat is back', async () => {
        const getChatOutputs = vi.fn(
            () => Promise.reject(new Error('No connection')) as Promise<{ outputs: ChatOutput[] }>
        );
        await draw('c-6', { getChatOutputs });
        expect(rows()).toHaveLength(0);

        await act(async () => runInAction(() => (root.syncStatus = 'reconnecting')));
        getChatOutputs.mockResolvedValue({ outputs: [own(report)] });
        await act(async () => runInAction(() => (root.syncStatus = 'connected')));
        expect(rows()).toHaveLength(1);
    });

    it('lists image outputs, loads lazily on press into Lightbox gallery, steps, removes, and revokes object URLs', async () => {
        const img1: ChatImageOutput = {
            id: 'chio_1',
            projectId: FIXTURE_PROJECT_ID,
            chatId: 'c-6',
            image: { runId: 'r-1', itemId: 'it-1', imageId: 'img-1', mimeType: 'image/png', title: 'Workshop hero' },
            file: { folderId: 'fld_car_rental', path: 'assets/workshop.png' },
            createdAt: 1,
        };
        const img2: ChatImageOutput = {
            id: 'chio_2',
            projectId: FIXTURE_PROJECT_ID,
            chatId: 'c-6',
            image: { runId: 'r-1', itemId: 'it-2', imageId: 'img-2', mimeType: 'image/png', title: 'Icon sheet' },
            sourceChatId: 'c-6b',
            sourceTitle: 'Illustration thread',
            createdAt: 2,
        };
        const duplicateFile = own({ folderId: 'fld_car_rental', path: 'assets/workshop.png' }, { id: 'cho_dup' });
        const getToolImage = vi.fn(async (_r: string, _i: string, id: string) => new Blob([id], { type: 'image/png' }));
        const createUrl = vi
            .spyOn(URL, 'createObjectURL')
            .mockImplementation(blob => `blob:test-${(blob as Blob).size}-${createUrl.mock.calls.length}`);
        const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

        await draw('c-6', {
            getChatOutputs: async () => ({ outputs: [duplicateFile], images: [img1, img2] }),
            getToolImage,
        });

        // Saved copy deduplicates into one row, using its path as the title hint; no full images loaded on panel open.
        expect(rows()).toHaveLength(2);
        expect(rows()[0]?.querySelector('[slot="label"]')?.getAttribute('title')).toBe('assets/workshop.png');
        expect(rows()[1]?.textContent).toContain('Write the refund tests');
        expect(getToolImage).not.toHaveBeenCalled();

        // Press first image -> loads only that image and opens Lightbox (not openReference).
        await act(async () => (rows()[0] as HTMLElement).click());
        await vi.waitFor(() => expect(getToolImage).toHaveBeenCalledTimes(1));
        expect(openReference).not.toHaveBeenCalled();
        expect(document.body.querySelectorAll('[data-slot="lightbox-thumb"]')).toHaveLength(2);

        // Stepping to the second image loads it lazily.
        await act(async () => {
            document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
        });
        await vi.waitFor(() => expect(getToolImage).toHaveBeenCalledTimes(2));

        // Removing an image output revokes its object URL and removes the row.
        const removeButton = container.querySelector<HTMLElement>('button[aria-label="Remove output Icon sheet"]')!;
        await act(async () => removeButton.click());
        expect(rows()).toHaveLength(1);
        expect(revokeUrl).toHaveBeenCalled();
    });

    it('shows a toast when loading an image output fails', async () => {
        const img: ChatImageOutput = {
            id: 'chio_fail',
            projectId: FIXTURE_PROJECT_ID,
            chatId: 'c-6',
            image: { runId: 'r-1', itemId: 'it-1', imageId: 'broken', mimeType: 'image/png', title: 'Broken image' },
            createdAt: 1,
        };
        await draw('c-6', {
            getChatOutputs: async () => ({ outputs: [], images: [img] }),
            getToolImage: async () => {
                throw new Error('Not found');
            },
        });

        await act(async () => (rows()[0] as HTMLElement).click());
        await vi.waitFor(() => expect(toast.error).toHaveBeenCalledWith({ message: "Couldn't load image" }));
    });

    it('does not reopen a deleted original from its cached gallery thumbnail', async () => {
        const original: ChatImageOutput = {
            id: 'cho_original',
            projectId: FIXTURE_PROJECT_ID,
            chatId: 'c-6',
            image: {
                runId: 'r-1',
                itemId: 'it-1',
                imageId: 'original',
                mimeType: 'image/png',
                title: 'Original',
                original: true,
            },
            createdAt: 1,
        };
        const saved: ChatImageOutput = {
            ...original,
            id: 'cho_saved',
            image: { runId: 'r-1', itemId: 'it-2', imageId: 'saved', mimeType: 'image/png', title: 'Saved' },
            createdAt: 2,
        };
        let exists = true;
        const firstRead = Promise.withResolvers<void>();
        await draw('c-6', {
            getChatOutputs: async () => ({ outputs: [], images: [original, saved] }),
            getToolImage: async (_runId, _itemId, imageId) => {
                if (imageId === 'original') {
                    if (!exists) throw new Error('Not found');
                    await firstRead.promise;
                }
                return new Blob([imageId], { type: 'image/png' });
            },
        });

        const shownImage = () => document.body.querySelector('[role="dialog"] [data-status] img');
        const step = (key: string) =>
            act(async () => document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })));
        await act(async () => (rows()[0] as HTMLElement).click());
        await step('ArrowRight');
        await vi.waitFor(() => expect(shownImage()?.getAttribute('alt')).toBe('Saved'));
        await step('ArrowLeft');
        await act(async () => firstRead.resolve());
        await vi.waitFor(() => expect(shownImage()?.getAttribute('alt')).toBe('Original'));
        await act(async () =>
            document.querySelector<HTMLElement>('[role="dialog"] button[aria-label="Close"]')!.click()
        );
        await act(async () => (rows()[1] as HTMLElement).click());
        await vi.waitFor(() => expect(shownImage()?.getAttribute('alt')).toBe('Saved'));

        exists = false;
        await step('ArrowLeft');
        await vi.waitFor(() => expect(toast.error).toHaveBeenCalled());
        expect(shownImage()).toBeNull();
    });

    it('opens ordinary image files in Lightbox and falls back to openReference when unreadable', async () => {
        const readable = own({ folderId: 'fld_car_rental', path: 'assets/banner.png' }, { id: 'cho_png' });
        const missing = own({ folderId: 'fld_car_rental', path: 'assets/missing.webp' }, { id: 'cho_missing' });
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:file-banner');
        vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

        await draw('c-6', {
            getChatOutputs: async () => ({ outputs: [readable, missing], images: [] }),
        });
        const fs = transport.fileSystem(FIXTURE_PROJECT_ID, 'fld_car_rental');
        await fs.write('assets/banner.png', new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }));

        // Readable PNG opens in Lightbox, not openReference.
        await act(async () => (rows()[0] as HTMLElement).click());
        await vi.waitFor(() =>
            expect(document.body.querySelector('[data-status] img')?.getAttribute('src')).toBe('blob:file-banner')
        );
        expect(openReference).not.toHaveBeenCalled();

        // Unreadable WebP falls back to openReference.
        await act(async () => (rows()[1] as HTMLElement).click());
        await vi.waitFor(() =>
            expect(vi.mocked(openReference)).toHaveBeenCalledWith(
                root,
                root.selectedProject,
                missing.output,
                expect.objectContaining({ place: { folder: { id: 'fld_car_rental', path: '/Users/dev/car-rental' } } })
            )
        );
    });

    it('offers Download in the row context menu and Lightbox context menu only on remote transports', async () => {
        vi.mocked(saveFile).mockClear();
        const fileOutput = own({ folderId: 'fld_car_rental', path: 'docs/plan.md' }, { id: 'cho_plan' });
        const imgOutput: ChatImageOutput = {
            id: 'chi_shot',
            projectId: FIXTURE_PROJECT_ID,
            chatId: 'c-6',
            image: { runId: 'r-1', itemId: 'i-1', imageId: 'shot', mimeType: 'image/png', title: 'Shot' },
            createdAt: 1,
        };
        const png = new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' });
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:shot');
        vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

        await draw('c-6', {
            isLocal: false,
            getChatOutputs: async () => ({ outputs: [fileOutput], images: [imgOutput] }),
            getToolImage: async () => png,
        });
        await transport.fileSystem(FIXTURE_PROJECT_ID, 'fld_car_rental').write('docs/plan.md', '# Plan');

        // No visible Download button on the rows.
        expect([...container.querySelectorAll('button')].some(btn => btn.textContent?.includes('Download'))).toBe(
            false
        );

        // Right-click file output row -> Download.
        await act(async () => {
            rows()[0]!.dispatchEvent(
                new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 16, clientY: 16 })
            );
        });
        const downloadFileItem = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
            el => el.textContent === 'Download'
        );
        expect(downloadFileItem).toBeDefined();
        await act(async () => downloadFileItem!.click());
        await vi.waitFor(() => expect(saveFile).toHaveBeenCalledWith('plan.md', expect.any(Blob)));

        // Open image output in Lightbox and right-click image -> Download.
        vi.mocked(saveFile).mockClear();
        await act(async () => (rows()[1] as HTMLElement).click());
        await vi.waitFor(() => expect(document.body.querySelector('[role="dialog"] [data-status] img')).not.toBeNull());
        await act(async () => {
            document.body
                .querySelector('[role="dialog"] [data-status] img')!
                .dispatchEvent(
                    new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 40 })
                );
        });
        const downloadImgItem = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
            el => el.textContent === 'Download'
        );
        expect(downloadImgItem).toBeDefined();
        await act(async () => downloadImgItem!.click());
        await vi.waitFor(() => expect(saveFile).toHaveBeenCalledWith('Shot.png', png));
    });
});
