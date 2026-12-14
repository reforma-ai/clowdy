// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { observer } from 'mobx-react-lite';
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    createFixtureData,
    FIXTURE_PROJECT_ID,
    withFixtureLastRun,
    withFixtureWorkspace,
} from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { backends } from '../backends/backendsStore';
import { LOCAL, ME, machine, mockBackends, TEAM_BACKEND } from '../backends/testing';
import { SummaryPullRequests } from '../chats/SummaryBlocks';
import { useSummaryGit } from '../chats/useSummaryGit';
import { useChangesSummary } from '../sidePanel/useChangesSummary';
import { ChangesSidebar } from './ChangesSidebar';
import { type GitPlaceKey, gitFactsOf } from './gitFacts';
import { clearGitHubIdentities } from './gitHubIdentity';
import {
    configureGitHubPolicy,
    gitHubGateForChat,
    gitHubGateOf,
    guardGitHubIdentity,
    withIssuingChat,
} from './gitHubIdentityGate';
import { GitHubIdentityPreferences, gitHubRepositoryOf } from './gitHubIdentityRules';
import { WindowGitHubPolicy } from './gitHubPolicy';
import { type PlaceChanges, placeChangesOf } from './PlaceChanges';
import { IssuingChatContext, useChatGitHubIdentity } from './useChatGitHubIdentity';

import type { BackendFolder, BackendGitHubGrant, BackendGitHubOperation, WorkerBackendState } from '@clowdy/protocol';
import type { BackendRequest, BackendResponse } from '../../../shared/backends';
import type { FixtureGitWritesOptions } from '../../daemon/fixtureGitWrites';
import type { Transport } from '../../daemon/transport';
import type { Place } from '../sidePanel/currentPlace';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('./RemoteMenu', async importOriginal => ({
    RemoteMenu: observer((await importOriginal<typeof import('./RemoteMenu')>()).RemoteMenu),
}));
vi.mock('./CreatePullRequest', async importOriginal => ({
    CreatePullRequest: observer((await importOriginal<typeof import('./CreatePullRequest')>()).CreatePullRequest),
}));
vi.mock('./TeamPullRequest', async importOriginal => ({
    TeamPullRequest: observer((await importOriginal<typeof import('./TeamPullRequest')>()).TeamPullRequest),
}));
vi.mock('./GitHubIdentityPicker', async importOriginal => ({
    GitHubIdentityPicker: observer(
        (await importOriginal<typeof import('./GitHubIdentityPicker')>()).GitHubIdentityPicker
    ),
}));
vi.mock('./CommitBox', async importOriginal => ({
    CommitBox: observer((await importOriginal<typeof import('./CommitBox')>()).CommitBox),
}));

const KEY: GitPlaceKey = { projectId: FIXTURE_PROJECT_ID, folderId: 'fld_car_rental', workspaceId: 'wks_ab12cd34' };
const PLACE = { folderId: KEY.folderId, workspaceId: KEY.workspaceId };
const CHAT = 'c-9';
const SPACE = 'space_1';
const REPOSITORY = 'acme/car-rental';
const MACHINE = 'machine_1';
const EXECUTE = `POST /v1/spaces/${SPACE}/github/execute`;

let container: HTMLDivElement;
let root: Root;
let store: RootStore;
let fixture: FixtureTransport;
let transport: Transport;
let model: PlaceChanges;
let stopFacts: () => void;
let executed: Record<string, unknown>[];

const settle = () =>
    act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
    });
const press = (target: Element) =>
    act(async () => {
        target.dispatchEvent(
            new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
        );
        target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        target.dispatchEvent(
            new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
        );
        target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        (target as HTMLElement).click();
    });

const picker = () => container.querySelector<HTMLButtonElement>('button[aria-label^="GitHub identity"]') ?? undefined;
const dropdown = () => container.querySelector<HTMLButtonElement>('button[aria-label="More source control actions"]')!;
const syncButton = () => container.querySelector<HTMLButtonElement>('[data-sync] button')!;
const menuItems = () => [...document.querySelectorAll<HTMLElement>('[role="menu"] [role^="menuitem"]')];
const item = (label: string) => menuItems().find(candidate => candidate.textContent?.startsWith(label))!;
const isOff = (label: string) => item(label).getAttribute('aria-disabled') === 'true';
const note = () => container.querySelector('[role="note"]')?.textContent;
const dialogText = () => document.querySelector('[role="alertdialog"], [role="dialog"]')?.textContent ?? '';

async function openMenu(trigger: Element) {
    await press(trigger);
    await settle();
}

async function closeMenus() {
    await act(async () => {
        (document.activeElement ?? document.body).dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
        );
    });
    await settle();
}

const grantOf = (operations: BackendGitHubOperation[]): BackendGitHubGrant => ({
    spaceId: SPACE,
    repository: REPOSITORY,
    installationId: 7,
    repositoryId: 70,
    operations,
    revision: 1,
});

interface Setup {
    owner?: string;
    grants?: BackendGitHubGrant[];
    execute?: (request: BackendRequest) => BackendResponse;
    gitWrites?: FixtureGitWritesOptions;
    /** Remote URL reported for the Space folder. */
    gitUrl?: string;
    /** Remote URL reported by the daemon's `getFolderGit`; defaults to `gitUrl`. */
    localGitUrl?: string | null;
    /** Space folders returned by `/v1/spaces/:s/folders`. */
    spaceFolders?: BackendFolder[];
    /** What the window knows of `/v1/backend-worker`: `ready`, `loading` never answers, `failed` refuses. */
    workerStatus?: 'loading' | 'ready' | 'failed';
    /** Whether the project is linked to the Space. */
    linked?: boolean;
    /** Which backend hosts the Space link. */
    connection?: 'team' | 'local';
    /** The chat the Changes tab shows. */
    chatId?: string;
    /** Who the backend says owns the machine when an action asks again; `error` fails that read. */
    ownerNow?: string | 'error';
}

const Sidebar = observer(ChangesSidebar);

const Harness = observer(({ place, chatId }: { place: Place; chatId: string }) => {
    const identity = useChatGitHubIdentity(FIXTURE_PROJECT_ID, chatId, place);
    return (
        <IssuingChatContext value={chatId}>
            <Sidebar
                model={model}
                place={place}
                projectId={FIXTURE_PROJECT_ID}
                toggle={null}
                gitHubIdentity={identity}
            />
        </IssuingChatContext>
    );
});

let policy: WindowGitHubPolicy;
let worker: WorkerBackendState;

async function start({
    workerStatus = 'ready',
    owner = ME.id,
    ownerNow = owner,
    grants = [grantOf(['clone', 'fetch', 'push', 'create_pull_request'])],
    execute = () => ({ ok: true, status: 200, body: { ok: true } }),
    gitWrites = { clean: true, remote: 'ahead' },
    gitUrl = 'https://github.com/Acme/Car-Rental.git',
    localGitUrl = gitUrl,
    spaceFolders,
    linked = true,
    connection = 'team',
    chatId = CHAT,
}: Setup = {}) {
    const activeConnection = connection === 'local' ? LOCAL : TEAM_BACKEND;
    const activeBackendId = activeConnection.backendId!;
    executed = [];
    const data = withFixtureLastRun(withFixtureWorkspace(createFixtureData()));
    fixture = new FixtureTransport({ data, gitWrites });
    const readInfo = fixture.getProjectsInfo.bind(fixture);
    vi.spyOn(fixture, 'getProjectsInfo').mockImplementation(async projectId => {
        const infos = await readInfo(projectId);
        return infos.map(info => ({
            ...info,
            folders: info.folders.map(folder =>
                folder.folderId === KEY.folderId ? { ...folder, remoteUrl: localGitUrl ?? undefined } : folder
            ),
        }));
    });
    transport = guardGitHubIdentity(fixture);
    store = new RootStore(transport);
    await store.load();
    store.selectProject(FIXTURE_PROJECT_ID);

    const bridge = mockBackends([activeConnection], {
        'GET /v1/machines': {
            ok: true,
            status: 200,
            body: [machine({ id: MACHINE, name: 'Studio', ownerUserId: owner })],
        },
        [`GET /v1/machines/${MACHINE}`]: () =>
            ownerNow === 'error'
                ? { ok: false, status: 0, error: 'unreachable' }
                : { ok: true, status: 200, body: machine({ id: MACHINE, name: 'Studio', ownerUserId: ownerNow }) },
        'GET /v1/identity': {
            ok: true,
            status: 200,
            body: {
                backendId: activeBackendId,
                protocol: 1,
                principal: { backendId: activeBackendId, kind: 'client', userId: ME.id },
            },
        },
        'GET /v1/teams': { ok: true, status: 200, body: [] },
        [`GET /v1/spaces/${SPACE}/folders`]: {
            ok: true,
            status: 200,
            body: spaceFolders ?? [{ id: 'folder_1', spaceId: SPACE, name: 'car-rental', git: { url: gitUrl } }],
        },
        [`GET /v1/spaces/${SPACE}/github`]: { ok: true, status: 200, body: grants },
        [EXECUTE]: request => {
            executed.push(request.body as Record<string, unknown>);
            return execute(request);
        },
    });
    worker = {
        memberships: [{ backendId: activeBackendId, url: activeConnection.url, machineId: MACHINE, pinnedCa: false }],
        links: linked ? [{ projectId: FIXTURE_PROJECT_ID, backendId: activeBackendId, spaceId: SPACE }] : [],
    };
    const read = vi.spyOn(fixture, 'getBackendWorker');
    if (workerStatus === 'ready') read.mockImplementation(async () => structuredClone(worker));
    else if (workerStatus === 'failed') read.mockRejectedValue(new Error('down'));
    else read.mockReturnValue(new Promise(() => undefined));
    policy = new WindowGitHubPolicy(backends, {
        projectIds: () => store.projects.map(project => project.id),
        project: projectId => {
            const state = store.projectState(projectId);
            return state && { folders: state.project.folders, chats: state.chats, transport };
        },
    });
    configureGitHubPolicy(policy);
    await backends.start(bridge, transport).loaded;
    if (workerStatus !== 'loading') await policy.check();

    const facts = gitFactsOf(transport);
    const project = store.selectedProject!;
    const folder = project.project.folders.find(candidate => candidate.id === KEY.folderId)!;
    const place: Place = { folder, workspace: project.chats.get(CHAT)!.workspace! };
    stopFacts = facts.observe(KEY);
    model = placeChangesOf(transport, facts.of(KEY));
    await settle();
    act(() =>
        root.render(
            <RootStoreProvider value={store}>
                <Harness place={place} chatId={chatId} />
            </RootStoreProvider>
        )
    );
    for (let i = 0; i < 4; i++) await settle();
}

beforeEach(() => {
    const create = Modal.create.bind(Modal);
    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
    localStorage.clear();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(async () => {
    for (const modal of [...Modal.opened].reverse()) await act(async () => modal.close(false));
    act(() => root.unmount());
    container.remove();
    stopFacts?.();
    store?.dispose();
    configureGitHubPolicy(undefined);
    clearGitHubIdentities();
    localStorage.clear();
    vi.restoreAllMocks();
});

describe('the repository of a Space folder', () => {
    it('reads owner/name of github.com addresses in lower case and nothing else', () => {
        expect(gitHubRepositoryOf('https://github.com/Acme/Car-Rental.git')).toBe('acme/car-rental');
        expect(gitHubRepositoryOf('git@github.com:Acme/car-rental.git')).toBe('acme/car-rental');
        expect(gitHubRepositoryOf('ssh://git@github.com/acme/car-rental')).toBe('acme/car-rental');
        expect(gitHubRepositoryOf('https://gitlab.com/acme/car-rental.git')).toBeUndefined();
        expect(gitHubRepositoryOf('https://github.com/acme')).toBeUndefined();
        expect(gitHubRepositoryOf(undefined)).toBeUndefined();
    });
});

describe('a local chat', () => {
    it('has no selector and fetches with this computer’s Git as before', async () => {
        await start({ linked: false });
        const fetch = vi.spyOn(fixture, 'fetchGit');

        expect(picker()).toBeUndefined();
        await openMenu(dropdown());
        await press(item('Fetch origin'));
        await settle();

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(executed).toEqual([]);
    });

    it('has no selector when the Space folder is not on GitHub', async () => {
        await start({ gitUrl: 'https://gitlab.com/acme/car-rental.git' });
        const fetch = vi.spyOn(fixture, 'fetchGit');

        expect(picker()).toBeUndefined();
        await openMenu(dropdown());
        await press(item('Fetch origin'));
        await settle();

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(executed).toEqual([]);
    });
    it('keeps Git on this computer to the machine owner when the Space folder is not on GitHub', async () => {
        await start({ gitUrl: 'https://gitlab.com/acme/car-rental.git', owner: 'someone-else' });
        const fetch = vi.spyOn(fixture, 'fetchGit');

        expect(picker()).toBeUndefined();
        await openMenu(dropdown());
        await press(item('Fetch origin'));
        await settle();

        expect(fetch).not.toHaveBeenCalled();
        expect(executed).toEqual([]);
    });
});

describe('the GitHub identity of a chat of a Space', () => {
    it('starts on the creation identity and fetches through the team GitHub App', async () => {
        await start();
        const fetch = vi.spyOn(fixture, 'fetchGit');

        expect(picker()?.getAttribute('aria-label')).toBe('GitHub identity: Team GitHub App');
        await openMenu(picker()!);
        expect(item('Team GitHub App').textContent).toContain(`${REPOSITORY}: Fetch, Push, PRs`);
        expect(item('Your GitHub account').getAttribute('aria-disabled')).not.toBe('true');
        await closeMenus();

        await openMenu(dropdown());
        await press(item('Fetch origin'));
        await settle();

        expect(fetch).not.toHaveBeenCalled();
        expect(executed).toEqual([
            {
                identity: 'team',
                repository: REPOSITORY,
                machineId: MACHINE,
                operation: 'fetch',
                chatId: CHAT,
                folderId: 'folder_1',
            },
        ]);
    });

    it('pushes the checked-out branch through the team GitHub App from the main button', async () => {
        await start();
        const push = vi.spyOn(fixture, 'pushGit');
        const sync = vi.spyOn(fixture, 'syncGit');

        expect(syncButton().closest('[data-sync]')?.getAttribute('data-sync')).toBe('push');
        await press(syncButton());
        await settle();

        expect(push).not.toHaveBeenCalled();
        expect(sync).not.toHaveBeenCalled();
        expect(executed.map(body => body.operation)).toEqual(['push']);
    });

    it('takes the choice remembered for the chat over the creation identity', async () => {
        new GitHubIdentityPreferences(localStorage).write('backend_team', CHAT, 'personal');
        await start();
        const fetch = vi.spyOn(fixture, 'fetchGit');

        expect(picker()?.getAttribute('aria-label')).toBe('GitHub identity: Your GitHub account');
        await openMenu(dropdown());
        await press(item('Fetch origin'));
        await settle();

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(executed).toEqual([]);
    });

    it('remembers a switch for the chat', async () => {
        await start();

        await openMenu(picker()!);
        await press(item('Your GitHub account'));
        await settle();

        expect(picker()?.getAttribute('aria-label')).toBe('GitHub identity: Your GitHub account');
        expect(new GitHubIdentityPreferences(localStorage).read('backend_team', CHAT)).toBe('personal');
    });

    it('offers this computer’s account only to the machine owner', async () => {
        await start({ owner: 'user_colleague' });

        await openMenu(picker()!);
        expect(item('Your GitHub account').getAttribute('aria-disabled')).toBe('true');
        expect(item('Your GitHub account').textContent).toContain('Only the machine owner can use their own account');
        await press(item('Your GitHub account'));
        await settle();

        expect(picker()?.getAttribute('aria-label')).toBe('GitHub identity: Team GitHub App');
        expect(new GitHubIdentityPreferences(localStorage).read('backend_team', CHAT)).toBeUndefined();
    });

    it('keeps a remembered personal choice on a machine the member does not own, and runs nothing', async () => {
        new GitHubIdentityPreferences(localStorage).write('backend_team', CHAT, 'personal');
        await start({ owner: 'user_colleague' });
        const fetch = vi.spyOn(fixture, 'fetchGit');

        expect(picker()?.getAttribute('aria-label')).toBe('GitHub identity: Your GitHub account');
        expect(note()).toBe('Only the machine owner can use their own account');
        await openMenu(dropdown());
        expect(isOff('Fetch origin')).toBe(true);
        expect(item('Fetch origin').textContent).toContain('Only the machine owner can use their own account');
        await press(item('Fetch origin'));
        await settle();

        expect(fetch).not.toHaveBeenCalled();
        expect(executed).toEqual([]);
    });

    it('shows the operations the grant leaves out, each with its reason', async () => {
        await start({ grants: [grantOf(['clone', 'fetch'])] });
        const push = vi.spyOn(fixture, 'pushGit');

        await openMenu(picker()!);
        expect(item('Team GitHub App').textContent).toContain(`${REPOSITORY}: Fetch`);
        expect(item('Team GitHub App').textContent).not.toContain('Push');
        await closeMenus();

        await openMenu(dropdown());
        expect(isOff('Fetch origin')).toBe(false);
        expect(isOff('Push origin')).toBe(true);
        expect(item('Push origin').textContent).toContain(`Your team has no push access to ${REPOSITORY}`);
        await closeMenus();

        expect(syncButton().disabled || syncButton().getAttribute('aria-disabled') === 'true').toBe(true);
        expect(container.querySelector('button[aria-label="Create PR"]')?.getAttribute('disabled')).not.toBeNull();
        expect(push).not.toHaveBeenCalled();
    });

    it('keeps a revoked team choice selected and does not fall back to this computer’s account', async () => {
        new GitHubIdentityPreferences(localStorage).write('backend_team', CHAT, 'team');
        await start({ grants: [grantOf([])] });
        const fetch = vi.spyOn(fixture, 'fetchGit');
        const pr = vi.spyOn(fixture, 'getGitPullRequest');

        expect(picker()?.getAttribute('aria-label')).toBe('GitHub identity: Team GitHub App');
        expect(note()).toBe(`Your team has no GitHub App access to ${REPOSITORY}`);
        await openMenu(dropdown());
        expect(isOff('Fetch origin')).toBe(true);
        expect(isOff('Push origin')).toBe(true);
        await press(item('Fetch origin'));
        await settle();

        expect(fetch).not.toHaveBeenCalled();
        expect(pr).not.toHaveBeenCalled();
        expect(executed).toEqual([]);
    });

    it('asks for a choice when the repo has no matching team grant', async () => {
        await start({ grants: [] });

        expect(picker()?.getAttribute('aria-label')).toBe('GitHub identity: Choose an identity');
        expect(note()).toBe('Choose a GitHub identity');
        await openMenu(dropdown());
        expect(isOff('Fetch origin')).toBe(true);
        expect(item('Fetch origin').textContent).toContain('Choose a GitHub identity');
    });

    it('shows a refused push and never repeats it with this computer’s account', async () => {
        await start({
            execute: () => ({ ok: false, status: 403, error: 'forbidden' }),
        });
        const push = vi.spyOn(fixture, 'pushGit');
        const sync = vi.spyOn(fixture, 'syncGit');

        await openMenu(dropdown());
        await press(item('Push origin'));
        for (let i = 0; i < 3; i++) await settle();

        expect(executed.map(body => body.operation)).toEqual(['push']);
        expect(push).not.toHaveBeenCalled();
        expect(sync).not.toHaveBeenCalled();
        expect(dialogText()).toContain(`Your team has no push access to ${REPOSITORY}`);
    });

    it('shows the backend’s words for a failed operation instead of calling it a missing grant', async () => {
        await start({
            execute: () => ({ ok: false, status: 403, error: 'forbidden', message: 'Team Git operation failed' }),
        });

        await openMenu(dropdown());
        await press(item('Push origin'));
        for (let i = 0; i < 3; i++) await settle();

        expect(dialogText()).toContain('Team Git operation failed');
        expect(dialogText()).not.toContain('no push access');
    });

    it('resolves a chat’s gate from its own link at once, with nothing mounted', async () => {
        await start();
        act(() => root.unmount());
        root = createRoot(container);

        expect(gitHubGateForChat(FIXTURE_PROJECT_ID, CHAT, PLACE)?.kind).toBe('team');
        // The place's shared reads are closed: a chat there uses the team identity.
        expect(gitHubGateOf(FIXTURE_PROJECT_ID, PLACE)?.kind).toBe('blocked');
    });

    it('shows an offline machine as the backend says', async () => {
        await start({
            execute: () => ({ ok: false, status: 409, error: 'conflict', message: 'The machine is offline' }),
        });
        const fetch = vi.spyOn(fixture, 'fetchGit');

        await openMenu(dropdown());
        await press(item('Fetch origin'));
        for (let i = 0; i < 3; i++) await settle();

        expect(executed).toHaveLength(1);
        expect(fetch).not.toHaveBeenCalled();
        expect(dialogText()).toContain('The machine is offline');
    });

    it('creates a pull request through the team GitHub App with the title and description given', async () => {
        await start();
        const create = vi.spyOn(fixture, 'createGitPullRequest');
        const push = vi.spyOn(fixture, 'pushGit');

        const button = container.querySelector<HTMLButtonElement>('button[aria-label="Create PR"]')!;
        expect(button).not.toBeNull();
        await press(button);
        await settle();
        const title = document.querySelector<HTMLInputElement>('input[aria-label="Title"]')!;
        const description = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Description"]')!;
        await act(async () => {
            const setValue = (element: HTMLInputElement | HTMLTextAreaElement, value: string) => {
                const prototype = Object.getPrototypeOf(element);
                Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(element, value);
                element.dispatchEvent(new Event('input', { bubbles: true }));
            };
            setValue(title, 'Add booking');
            setValue(description, 'Books a car');
        });
        const submit = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button[type="submit"]')][0]!;
        await press(submit);
        for (let i = 0; i < 4; i++) await settle();

        expect(push).not.toHaveBeenCalled();
        expect(create).not.toHaveBeenCalled();
        const operations = executed.map(body => body.operation);
        expect(operations.at(-1)).toBe('create_pull_request');
        expect(executed.at(-1)?.pullRequest).toEqual({
            title: 'Add booking',
            body: 'Books a car',
            head: 'clowdy/ab12cd34',
            base: expect.any(String),
        });
    });
});

describe('the guard on the transport', () => {
    it('answers a closed place’s pull request without asking gh, and asks for a place of personal chats', async () => {
        await start();
        const read = vi.spyOn(fixture, 'getGitPullRequest');

        expect(await transport.getGitPullRequest(FIXTURE_PROJECT_ID, PLACE)).toEqual({
            isRepository: true,
            access: 'unsupported',
        });
        await expect(transport.pullGit(FIXTURE_PROJECT_ID, PLACE)).rejects.toThrow();
        expect(read).not.toHaveBeenCalled();

        await start({ linked: false });
        const nativeRead = vi.spyOn(fixture, 'getGitPullRequest');
        await transport.getGitPullRequest(FIXTURE_PROJECT_ID, { folderId: KEY.folderId });
        expect(nativeRead).toHaveBeenCalledTimes(1);
    });
});

describe('fail-closed GitHub identity', () => {
    it('keeps every project closed until worker state is known, a local one too', async () => {
        await start({ linked: false, workerStatus: 'loading' });
        const fetch = vi.spyOn(fixture, 'fetchGit');
        const pr = vi.spyOn(fixture, 'getGitPullRequest');

        expect(note()).toBe('Checking the GitHub identity');
        await openMenu(dropdown());
        expect(isOff('Fetch origin')).toBe(true);
        expect(item('Fetch origin').textContent).toContain('Checking the GitHub identity');
        await press(item('Fetch origin'));
        await settle();
        await expect(transport.getGitHubAccount()).rejects.toThrow('Checking the GitHub identity');

        expect(fetch).not.toHaveBeenCalled();
        expect(pr).not.toHaveBeenCalled();
    });

    it('keeps a local project closed when the first read failed, and opens it on Retry', async () => {
        await start({ linked: false, workerStatus: 'failed' });
        const fetch = vi.spyOn(fixture, 'fetchGit');

        expect(note()).toBe("Couldn't read the GitHub identity");
        await openMenu(dropdown());
        expect(isOff('Fetch origin')).toBe(true);
        await closeMenus();

        vi.spyOn(fixture, 'getBackendWorker').mockImplementation(async () => structuredClone(worker));
        await press(
            [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Retry')!
        );
        for (let i = 0; i < 3; i++) await settle();

        expect(note()).toBeUndefined();
        await openMenu(dropdown());
        await press(item('Fetch origin'));
        await settle();
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('treats a chat whose folder has no matching Space folder as having no identity, and lets the owner pick their own account', async () => {
        await start({ spaceFolders: [] });
        const fetch = vi.spyOn(fixture, 'fetchGit');

        expect(picker()?.getAttribute('aria-label')).toBe('GitHub identity: Choose an identity');
        expect(note()).toBe("Couldn't find the chat's Space folder");
        await openMenu(dropdown());
        expect(isOff('Fetch origin')).toBe(true);
        await press(item('Fetch origin'));
        await settle();
        expect(fetch).not.toHaveBeenCalled();
        expect(executed).toEqual([]);
        await closeMenus();

        await openMenu(picker()!);
        expect(item('Team GitHub App').getAttribute('aria-disabled')).toBe('true');
        await press(item('Your GitHub account'));
        await settle();
        await openMenu(dropdown());
        await press(item('Fetch origin'));
        await settle();

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(executed).toEqual([]);
    });

    it('keeps a chat with no known folder closed for a member who does not own the machine', async () => {
        await start({ spaceFolders: [], owner: 'user_colleague' });

        await openMenu(picker()!);
        expect(item('Your GitHub account').getAttribute('aria-disabled')).toBe('true');
        expect(item('Team GitHub App').getAttribute('aria-disabled')).toBe('true');
    });
});

describe('this computer’s account on a chat of a Space', () => {
    it('asks the backend again who owns the machine right before running, and refuses when it changed', async () => {
        new GitHubIdentityPreferences(localStorage).write('backend_team', CHAT, 'personal');
        await start({ ownerNow: 'user_colleague' });
        const fetch = vi.spyOn(fixture, 'fetchGit');

        expect(picker()?.getAttribute('aria-label')).toBe('GitHub identity: Your GitHub account');
        await openMenu(dropdown());
        await press(item('Fetch origin'));
        for (let i = 0; i < 3; i++) await settle();

        expect(fetch).not.toHaveBeenCalled();
        expect(dialogText()).toContain('Only the machine owner can use their own account');
    });

    it('refuses when the owner cannot be read again', async () => {
        new GitHubIdentityPreferences(localStorage).write('backend_team', CHAT, 'personal');
        await start({ ownerNow: 'error' });
        const fetch = vi.spyOn(fixture, 'fetchGit');

        await openMenu(dropdown());
        await press(item('Fetch origin'));
        for (let i = 0; i < 3; i++) await settle();

        expect(fetch).not.toHaveBeenCalled();
        expect(dialogText()).toContain("Couldn't confirm the machine owner");
    });
});

describe('chats that share a place', () => {
    it('lets a personal chat in the place of a team chat run with this computer’s Git, while the shared reads stay closed', async () => {
        new GitHubIdentityPreferences(localStorage).write('backend_team', 'c-11', 'personal');
        await start({ chatId: 'c-11' });
        const fetch = vi.spyOn(fixture, 'fetchGit');
        const pr = vi.spyOn(fixture, 'getGitPullRequest');

        expect(picker()?.getAttribute('aria-label')).toBe('GitHub identity: Your GitHub account');
        await openMenu(dropdown());
        await press(item('Fetch origin'));
        await settle();

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(executed).toEqual([]);
        await transport.getGitPullRequest(FIXTURE_PROJECT_ID, PLACE);
        expect(pr).not.toHaveBeenCalled();
    });

    it('never lets one chat’s team identity authorize another chat’s action', async () => {
        await start({ chatId: 'c-11', grants: [] });
        const fetch = vi.spyOn(fixture, 'fetchGit');

        await openMenu(dropdown());
        expect(isOff('Fetch origin')).toBe(true);
        expect(item('Fetch origin').textContent).toContain('Choose a GitHub identity');
        await expect(withIssuingChat('c-11', () => transport.fetchGit(FIXTURE_PROJECT_ID, PLACE))).rejects.toThrow(
            'Choose a GitHub identity'
        );

        expect(fetch).not.toHaveBeenCalled();
        expect(executed).toEqual([]);
    });

    it('closes an action with no issuing chat when any chat of the place uses another identity', async () => {
        await start({ chatId: 'c-11' });
        const fetch = vi.spyOn(fixture, 'fetchGit');

        await expect(transport.fetchGit(FIXTURE_PROJECT_ID, PLACE)).rejects.toThrow();
        expect(fetch).not.toHaveBeenCalled();
        expect(executed).toEqual([]);
    });
});

describe('the push of a merged branch', () => {
    it('is closed for a place of a team chat, while a comparison stays local', async () => {
        await start({ chatId: 'c-11' });
        const merge = vi.spyOn(fixture, 'branchMergeGit');

        await expect(
            transport.branchMergeGit(FIXTURE_PROJECT_ID, PLACE, { action: 'push', target: 'main', commit: 'abc' })
        ).rejects.toThrow();
        expect(merge).not.toHaveBeenCalled();
        await transport
            .branchMergeGit(FIXTURE_PROJECT_ID, PLACE, {
                action: 'abort',
                target: 'main',
                commit: 'abc',
                sourceCommit: 'def',
            })
            .catch(() => undefined);
        expect(merge).toHaveBeenCalledTimes(1);
    });
});

describe('what the team identity cannot tell', () => {
    it('says pull request status is not available with the team app', async () => {
        await start();
        expect(container.textContent).toContain("PR status isn't available with the team app");
        expect(container.textContent).not.toContain("Upstream isn't tracked after a team push");
    });

    it('says the upstream is not tracked for a branch with none', async () => {
        await start({ gitWrites: { clean: true } });
        expect(container.textContent).toContain("Upstream isn't tracked after a team push");
    });
});

describe('summaries of a place', () => {
    it('does not ask gh for the pull requests of a chat on the team identity, and says why', async () => {
        await start();
        const history = vi.spyOn(fixture, 'getGitBranchPullRequests');
        act(() => root.unmount());
        root = createRoot(container);
        const Probe = observer(() => {
            const git = useSummaryGit(store.selectedProject!.chats.get(CHAT)!);
            return <SummaryPullRequests git={git} />;
        });
        act(() =>
            root.render(
                <RootStoreProvider value={store}>
                    <Probe />
                </RootStoreProvider>
            )
        );
        for (let i = 0; i < 3; i++) await settle();

        expect(history).not.toHaveBeenCalled();
        expect(container.textContent).toContain('Not available with the team GitHub App');
    });

    it('does not ask gh for the rail’s pull requests while a chat of the folder uses the team identity', async () => {
        await start();
        const history = vi.spyOn(fixture, 'getGitBranchPullRequests');
        act(() => root.unmount());
        root = createRoot(container);
        act(() => store.ui.forProject(FIXTURE_PROJECT_ID).openChat(CHAT));
        const Probe = observer(() => {
            useChangesSummary();
            return null;
        });
        act(() =>
            root.render(
                <RootStoreProvider value={store}>
                    <Probe />
                </RootStoreProvider>
            )
        );
        for (let i = 0; i < 3; i++) await settle();

        expect(history).not.toHaveBeenCalled();
    });

    it('uses this computer’s account automatically and hides the identity picker for a local backend Space', async () => {
        await start({ connection: 'local', grants: [] });
        const fetch = vi.spyOn(fixture, 'fetchGit');

        expect(picker()).toBeUndefined();
        expect(note()).toBeUndefined();
        await openMenu(dropdown());
        expect(isOff('Fetch origin')).toBe(false);
        expect(item('GitHub access')).toBeDefined();
        await press(item('Fetch origin'));
        await settle();

        expect(fetch).toHaveBeenCalledTimes(1);
    });
});
