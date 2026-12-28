import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';

import { memberActor } from '../src/actor';
import { listChatPullRequestLinks } from '../src/db/chatPullRequests';
import { getProject } from '../src/db/projects';
import {
    discoverChatPullRequest,
    linkChatPullRequest,
    listHydratedChatPullRequests,
    unlinkChatPullRequest,
} from '../src/domain/chatPullRequests';
import { createChat } from '../src/domain/chats';
import { PullRequests } from '../src/git/nativePullRequest';
import { admitInteractive } from '../src/http/interactive-socket';
import { toolsFor } from '../src/runs/tools';
import {
    cleanTempDirs,
    git,
    Harness,
    ScriptEngine,
    scriptEngines,
    startHarness,
    tempDir,
    toolDeps,
    waitFor,
} from './helpers';

afterAll(cleanTempDirs);

const harnesses: Harness[] = [];

afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

describe('chat pull requests', () => {
    test('propagates links from descendant threads to the root chat and deduplicates by URL', async () => {
        const h = await startHarness();
        harnesses.push(h);

        const repo = h.openRepo();
        const root = createChat(h.store, { projectId: repo.id, title: 'Coordinator' });
        const child = createChat(h.store, { projectId: repo.id, title: 'Worker thread', parentChatId: root.id });

        const linked = linkChatPullRequest(h.store, {
            chatId: child.id,
            url: 'https://github.com/acme/car-rental/pull/42/',
            branch: 'feat/child-work',
        });

        expect(linked.chatId).toBe(root.id);
        expect(linked.sourceChatId).toBe(child.id);
        expect(linked.url).toBe('https://github.com/acme/car-rental/pull/42');
        expect(linked.repo).toBe('acme/car-rental');
        expect(linked.number).toBe(42);
        expect(linked.provider).toBe('github');

        // Linking the same PR again merges branch metadata rather than duplicating.
        const second = linkChatPullRequest(h.store, {
            chatId: root.id,
            url: 'https://github.com/acme/car-rental/pull/42?tab=files',
        });

        expect(second.id).toBe(linked.id);
        expect(listChatPullRequestLinks(h.store.db, root.id)).toHaveLength(1);
        expect(h.events().some(e => e.data.type === 'chat.pullRequests.changed' && e.data.chatId === root.id)).toBe(
            true
        );

        expect(unlinkChatPullRequest(h.store, child.id, 'https://github.com/acme/car-rental/pull/42')).toBe(true);
        expect(listChatPullRequestLinks(h.store.db, root.id)).toHaveLength(0);
    });

    test('auto-links prUrl when a task location is added', async () => {
        const h = await startHarness();
        harnesses.push(h);

        const repo = h.openRepo();
        const root = createChat(h.store, { projectId: repo.id, title: 'Root chat' });
        const child = createChat(h.store, { projectId: repo.id, title: 'Child chat', parentChatId: root.id });
        const backend = await h.useTaskBackend(repo.id);
        const task = await backend.create('Implement change');
        const run = h.daemon.services.runs.createRun({
            project: getProject(h.store.db, repo.id)!,
            role: 'orchestrator',
            chatId: child.id,
            summary: 'Implement',
        });
        const tool = toolsFor(toolDeps(h.daemon.services), run, 'default').find(
            tool => tool.name === 'task_location_add'
        )!;
        await tool.execute(
            { taskId: task.id, path: repo.path, prUrl: 'https://github.com/acme/car-rental/pull/77' },
            new AbortController().signal
        );

        const links = listChatPullRequestLinks(h.store.db, root.id);
        expect(links).toHaveLength(1);
        expect(links[0]?.number).toBe(77);
        expect(links[0]?.sourceChatId).toBe(child.id);
    });

    test('allows agent tools chat_pr_link and chat_pr_unlink from a thread run', async () => {
        const engine = new ScriptEngine(async function* (turn) {
            yield* turn.call('chat_pr_link', {
                url: 'https://github.com/acme/car-rental/pull/88',
                branch: 'feat/tool-branch',
            });
            yield { type: 'done', result: 'linked' };
        });
        const h = await startHarness({}, { engines: scriptEngines(engine) });
        harnesses.push(h);

        const repo = h.openRepo();
        const root = createChat(h.store, { projectId: repo.id, title: 'Root' });
        const child = createChat(h.store, { projectId: repo.id, title: 'Child', parentChatId: root.id });

        const { runId } = h.ok('chat.send', { chatId: child.id, text: 'Link the PR' });
        await waitFor(() => h.run(runId).status === 'succeeded', 'child run finishes');

        const links = listChatPullRequestLinks(h.store.db, root.id);
        expect(links).toHaveLength(1);
        expect(links[0]?.number).toBe(88);
        expect(links[0]?.branch).toBe('feat/tool-branch');
    });

    test('exposes HTTP endpoints and interactive socket allowlist for chat pull requests', async () => {
        const pullRequests = {
            read: async () => ({ isRepository: true as const, access: 'ready' as const }),
            readHistory: async () => ({ branch: 'feat/mr-19', access: 'ready' as const, pullRequests: [] }),
            forget: async () => {},
            stop: () => {},
        } as unknown as PullRequests;
        const h = await startHarness({}, { pullRequests });
        harnesses.push(h);

        const repo = h.openRepo();
        const root = createChat(h.store, { projectId: repo.id, title: 'HTTP root' });

        const badRes = await h.fetch(`/v1/projects/${repo.id}/chats/${root.id}/pull-requests`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ url: 'https://example.com/not-a-pr' }),
        });
        expect(badRes.status).toBe(400);

        const postRes = await h.fetch(`/v1/projects/${repo.id}/chats/${root.id}/pull-requests`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                url: 'https://gitlab.com/acme/car-rental/-/merge_requests/19',
                branch: 'feat/mr-19',
            }),
        });
        expect(postRes.status).toBe(200);

        const getRes = await h.fetch(`/v1/projects/${repo.id}/chats/${root.id}/pull-requests`);
        expect(getRes.status).toBe(200);
        const listed = (await getRes.json()) as { items: Array<{ link: { number: number; provider?: string } }> };
        expect(listed.items).toHaveLength(1);
        expect(listed.items[0]?.link.number).toBe(19);
        expect(listed.items[0]?.link.provider).toBe('gitlab');

        const delRes = await h.fetch(
            `/v1/projects/${repo.id}/chats/${root.id}/pull-requests?url=${encodeURIComponent(
                'https://gitlab.com/acme/car-rental/-/merge_requests/19'
            )}`,
            { method: 'DELETE' }
        );
        expect(delRes.status).toBe(200);
        expect(await delRes.json()).toEqual({ removed: true });

        expect(admitInteractive('GET', `/v1/projects/${repo.id}/chats/${root.id}/pull-requests`)).toBeTruthy();
        expect(admitInteractive('POST', `/v1/projects/${repo.id}/chats/${root.id}/pull-requests`)).toBeTruthy();
        expect(admitInteractive('DELETE', `/v1/projects/${repo.id}/chats/${root.id}/pull-requests`)).toBeTruthy();
    });

    test('discovers and hydrates PRs opened on descendant worktree threads', async () => {
        const engine = new ScriptEngine(async function* () {
            yield { type: 'done', result: 'done' };
        });
        const h = await startHarness({}, { engines: scriptEngines(engine) });
        harnesses.push(h);

        const repo = h.openRepo();
        git(repo.path, 'remote', 'add', 'origin', 'https://github.com/acme/car-rental.git');
        const project = getProject(h.store.db, repo.id)!;
        const folderId = project.folders[0]!.id;

        const root = createChat(h.store, { projectId: repo.id, title: 'Coordinator', folderId });
        const { chat: child } = await h.okAsync('chat.create', {
            projectId: repo.id,
            title: 'Worker',
            parentChatId: root.id,
            folderId,
            workspace: { mode: 'new' },
        });
        const { runId } = h.ok('chat.send', { chatId: child.id, text: 'Open a PR' });
        await waitFor(() => h.run(runId).status === 'succeeded', 'worker run finishes');

        const fakePr = {
            number: 105,
            title: 'Child thread PR',
            url: 'https://github.com/acme/car-rental/pull/105',
            state: 'open' as const,
            head: child.workspace!.branch,
            base: 'main',
            updatedAt: Date.now(),
        };

        const pullRequests = {
            read: async () => ({
                isRepository: true as const,
                repo: { host: 'github.com', owner: 'acme', name: 'car-rental' },
                access: 'ready' as const,
                pullRequest: fakePr,
            }),
            readHistory: async () => ({
                branch: child.workspace!.branch,
                access: 'ready' as const,
                pullRequests: [fakePr],
            }),
        } as unknown as PullRequests;

        await discoverChatPullRequest(h.store, pullRequests, child.id);

        const hydrated = await listHydratedChatPullRequests(h.store, pullRequests, root.id);
        expect(hydrated).toHaveLength(1);
        expect(hydrated[0]?.link.chatId).toBe(root.id);
        expect(hydrated[0]?.link.sourceChatId).toBe(child.id);
        expect(hydrated[0]?.link.sourceTitle).toBe('Worker');
        expect(hydrated[0]?.pr?.title).toBe('Child thread PR');

        // One that is not of the branch checked out now is found in the history, and has its checks all the same.
        const checks = { state: 'passing' as const, passing: 2, failing: 0, pending: 0, skipped: 0 };
        const elsewhere = {
            read: async () => ({ ...(await pullRequests.read({} as never)), pullRequest: undefined }),
            readHistory: pullRequests.readHistory,
        } as unknown as PullRequests;
        const [found] = await listHydratedChatPullRequests(h.store, elsewhere, root.id, {
            withChecks: async (_project, _place, info) => info,
            checksFor: async () => checks,
        });
        expect(found?.pr).toMatchObject({ title: 'Child thread PR', checks });

        // A PR from another repository with the same number must not be overwritten by the local branch PR.
        linkChatPullRequest(h.store, {
            chatId: root.id,
            url: 'https://github.com/other-org/other-repo/pull/105',
            branch: child.workspace!.branch,
        });
        linkChatPullRequest(h.store, {
            chatId: root.id,
            url: 'https://git.example.org/acme/car-rental/pull/105',
            branch: child.workspace!.branch,
        });
        linkChatPullRequest(h.store, {
            chatId: root.id,
            url: 'https://github.com/Acme/Car-Rental/pull/0105',
            branch: child.workspace!.branch,
        });
        const afterCrossRepo = await listHydratedChatPullRequests(h.store, pullRequests, root.id);
        const foreign = afterCrossRepo.find(
            item => item.link.url === 'https://github.com/other-org/other-repo/pull/105'
        );
        expect(foreign?.pr).toBeUndefined();
        expect(foreign?.stale).toBe(true);
        expect(
            afterCrossRepo.find(item => item.link.url === 'https://git.example.org/acme/car-rental/pull/105')
        ).toMatchObject({
            stale: true,
        });
        expect(
            afterCrossRepo.find(item => item.link.url === 'https://github.com/Acme/Car-Rental/pull/0105')?.pr?.title
        ).toBe('Child thread PR');
    });

    test('scopes chat.pullRequests.changed events to the chat owner', async () => {
        const h = await startHarness();
        harnesses.push(h);

        const repo = h.openRepo();
        const ownerActor = memberActor('bnd_1', 'usr_alice', new Set([repo.id]));
        const otherActor = memberActor('bnd_1', 'usr_bob', new Set([repo.id]));
        const root = createChat(
            h.store,
            { projectId: repo.id, title: 'Alice private root', owner: { backendId: 'bnd_1', userId: 'usr_alice' } },
            undefined
        );

        linkChatPullRequest(h.store, {
            chatId: root.id,
            url: 'https://github.com/acme/car-rental/pull/91',
        });

        const aliceEvents = h.store.eventsAfter(0, repo.id, 100, ownerActor);
        const bobEvents = h.store.eventsAfter(0, repo.id, 100, otherActor);

        expect(aliceEvents.some(e => e.data.type === 'chat.pullRequests.changed' && e.data.chatId === root.id)).toBe(
            true
        );
        expect(bobEvents.some(e => e.data.type === 'chat.pullRequests.changed' && e.data.chatId === root.id)).toBe(
            false
        );
    });
});

// The stand-in `gh` is a POSIX shell script.
const withStandIn = process.platform === 'win32' ? describe.skip : describe;

withStandIn('the title of a pull request', () => {
    test("is read by its address and kept, for the repositories of the space's folders only", async () => {
        const bin = tempDir();
        const asked = join(bin, 'asked');
        writeFileSync(asked, '');
        writeFileSync(
            join(bin, 'gh'),
            [
                '#!/bin/sh',
                '[ "$1" = "api" ] || exit 0',
                `echo "$*" >> '${asked}'`,
                `echo '{"data":{"repository":{"pullRequest":{"title":"feat: chat outputs"}}}}'`,
                '',
            ].join('\n'),
            { mode: 0o755 }
        );
        const nativePullRequests = new PullRequests({
            env: () => ({ PATH: [bin, process.env.PATH].join(delimiter), HOME: bin }),
            fallbackPaths: [],
        });
        const h = await startHarness({}, { nativePullRequests });
        harnesses.push(h);
        const repo = h.openRepo();
        git(repo.path, 'remote', 'add', 'origin', 'git@github.com:Acme/car-rental.git');
        const route = `/v1/projects/${repo.id}/git/pull-request-title`;
        const titleOf = async (url: string) => (await h.fetch(`${route}?url=${encodeURIComponent(url)}`)).json();

        expect(await titleOf('https://github.com/acme/car-rental/pull/125')).toEqual({ title: 'feat: chat outputs' });
        expect(await titleOf('https://github.com/acme/car-rental/pull/125')).toEqual({ title: 'feat: chat outputs' });
        expect(await titleOf('https://github.com/acme/secret/pull/1')).toEqual({});
        expect(await titleOf('https://git.example.com/acme/car-rental/pull/1')).toEqual({});
        expect(await titleOf('not a pull request')).toEqual({});

        const calls = readFileSync(asked, 'utf8').trim().split('\n');
        expect(calls).toHaveLength(1);
        expect(calls[0]).toContain('number=125');
        expect(admitInteractive('GET', route)).toBeTruthy();
    });
});
