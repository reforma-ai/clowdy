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
import { RootStore, RootStoreProvider } from '../../stores';
import { openReference } from '../tasks/taskNav';
import { infoPanelPreferences } from './infoPanelPreferences';
import { chatOutputEntries, SummaryOutputs, withLocalFolders } from './SummaryOutputs';
import { ComposerBannerVariantContext } from './summaryContext';

import type { BackendFolder, ChatOutput, ChatPullRequestItem, ChatTaskLink, TaskReference } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';

vi.mock('@clowdy/components/Toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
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
                { key: 'CLO-1', references: [plan, report] },
                { key: 'CLO-2', references: [report] },
            ],
            () => false
        );

        expect(entries.map(({ reference, origin, own: held }) => [reference, origin, held !== undefined])).toEqual([
            [plan, undefined, true],
            [report, 'CLO-1', false],
        ]);
    });

    it('leaves out a pull request of a task only when Source control lists it', () => {
        const tasks = [{ key: 'CLO-1', references: [request] }];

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

describe('withLocalFolders', () => {
    it('gives the files of backend tasks the same folder of this device, and keeps one it does not have', () => {
        const backend = [
            { id: 'bf_app', name: 'app', git: null },
            { id: 'bf_docs', name: 'docs', git: null },
        ] as BackendFolder[];
        const [task] = withLocalFolders(
            [
                {
                    references: [
                        { folderId: 'bf_app', path: 'docs/plan.md' },
                        { folderId: 'bf_docs', path: 'a.md' },
                        report,
                    ],
                },
            ],
            backend,
            [{ id: 'fld', path: '/work/app' }]
        );

        expect(task!.references).toEqual([plan, { folderId: 'bf_docs', path: 'a.md' }, report]);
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
});
