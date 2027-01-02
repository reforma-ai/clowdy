import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';

import { backendFetch, backendLinkOf } from '../src/backend/client';
import { listChatPullRequestLinks } from '../src/db/chatPullRequests';
import { cloudAutomations } from './automation-cloud-fixture';
import { cleanup, closeFixtures } from './backend-workspace-fixture';
import { cleanTempDirs, git, tempDir, waitFor } from './helpers';
import { EVERYTHING, organizationDevice } from './organization-github-fixture';

import type { OrganizationDevice } from './organization-github-fixture';

afterEach(closeFixtures);
afterAll(cleanTempDirs);

const commit = (path: string) => git(path, 'commit', '-q', '--allow-empty', '-m', 'More work');
const WITHOUT_MERGE = EVERYTHING.filter(operation => operation !== 'merge_pull_request');

/** The daemon was started again, and Cloud answers the question of what is allowed with `answer`. */
function restartedWith(d: OrganizationDevice, answer: () => Response | Promise<Response>) {
    (d.h.daemon.services.organizationGitHub as unknown as { grants: Map<string, unknown> }).grants.clear();
    const before = globalThis.fetch;
    const restore = () => void (globalThis.fetch = before);
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
        new URL(input instanceof Request ? input.url : String(input)).pathname.endsWith('/github')
            ? answer()
            : before(input, init)) as typeof fetch;
    cleanup.push(restore);
    return restore;
}

describe('when Cloud does not say what is allowed', () => {
    test.each([
        ['429', () => Response.json({ error: 'rate_limited' }, { status: 429 })],
        ['503', () => new Response('Bad gateway', { status: 503 })],
        ['no answer', () => Promise.reject(new Error('timeout'))],
    ])(
        'after a restart (%s) nothing goes out under the account of the device',
        async (_, answer) => {
            const d = await organizationDevice();
            const { sh, path } = await d.chat();
            commit(path);
            const restore = restartedWith(d, answer);
            const push = await sh('git push -u origin HEAD');
            expect(push.code).not.toBe(0);
            // Its own git would have said that it did not reach this.
            expect(push.stderr).not.toContain('127.0.0.1');
            expect(push.stderr).not.toContain('sign-in of this device');
            restore();
            expect(await sh('git push -u origin HEAD')).toMatchObject({ code: 0 });
        },
        60_000
    );

    test('a run that was told to use the device goes on with it', async () => {
        const pushes: string[] = [];
        let d: OrganizationDevice;
        d = await organizationDevice({
            operations: [],
            script: async function* (turn) {
                yield { type: 'session', sessionId: `s-${turn.number}` };
                const { chatId } = d.h.store.db
                    .query('SELECT c.id AS chatId FROM chats c JOIN workspaces w ON w.id=c.workspace_id WHERE w.path=?')
                    .get(turn.options.cwd) as { chatId: string };
                const { sh, path } = await d.shell(chatId);
                commit(path);
                const restore = restartedWith(d, () => new Response('Bad gateway', { status: 503 }));
                pushes.push((await sh('git push -u origin HEAD')).stderr);
                restore();
                yield* turn.call('automation_done', { result: 'Tried' });
                yield { type: 'done' };
            },
        });
        const c = await cloudAutomations({ on: d });
        const automation = await c.create({ flow: [{ agent: 'work', do: 'Do the work' }] });
        const run = await c.until((await c.start(automation.id)).id, ({ finishedAt }) => finishedAt !== undefined);
        expect(run.git).toBe('device');
        expect(pushes).toEqual([expect.stringContaining('127.0.0.1')]);
    }, 60_000);

    test('a run in a folder without a repository goes on with the device too', async () => {
        const pushes: string[] = [];
        let d: OrganizationDevice;
        d = await organizationDevice({
            script: async function* (turn) {
                yield { type: 'session', sessionId: `s-${turn.number}` };
                const { chatId } = d.h.store.db
                    .query('SELECT id AS chatId FROM chats WHERE automation_run_id IS NOT NULL')
                    .get() as { chatId: string };
                const { sh, path } = await d.shell(chatId, turn.options.cwd);
                const own = join(path, 'own');
                git(path, 'init', '-q', own);
                commit(own);
                git(own, 'remote', 'add', 'origin', 'https://github.com/acme/unknown.git');
                const restore = restartedWith(d, () => new Response('Bad gateway', { status: 503 }));
                pushes.push((await sh('git -C own push -u origin HEAD')).stderr);
                restore();
                yield* turn.call('automation_done', { result: 'Tried' });
                yield { type: 'done' };
            },
        });
        const made = await d.f.call(d.f.client.token, `/v1/spaces/${d.space.id}/folders`, 'POST', {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: 'notes' }),
        });
        const { id } = (await made.json()) as { id: string };
        d.worker.mapFolder(d.f.backendId, d.space.id, id, tempDir('notes'));
        const c = await cloudAutomations({ on: d });
        const automation = await c.create({
            where: { device: 'Workspace', folder: 'notes' },
            flow: [{ agent: 'work', do: 'Do the work' }],
        });
        const run = await c.until((await c.start(automation.id)).id, ({ finishedAt }) => finishedAt !== undefined);
        expect(run.git).toBeUndefined();
        expect(pushes).toEqual([expect.stringContaining('127.0.0.1')]);
    }, 60_000);
});

test("a repository named apart from the folder is refused when the Organization allows it, and is the device's own otherwise", async () => {
    const d = await organizationDevice();
    const { sh, path } = await d.chat();
    const other = join(tempDir('apart'), 'other');
    git(path, 'init', '-q', other);
    const at = `${other}/.git`;
    const forms = [
        `git --git-dir=${at} push origin HEAD`,
        `GIT_DIR=${at} git push origin HEAD`,
        `git --git-dir ${at} push https://github.com/acme/app.git HEAD:refs/heads/work`,
    ];
    git(other, 'remote', 'add', 'origin', 'https://github.com/acme/app.git');
    for (const line of forms) {
        const push = await sh(line);
        expect([line, push.code]).not.toEqual([line, 0]);
        expect(push.stderr).toContain('GIT_DIR is not supported');
    }
    git(other, 'remote', 'set-url', 'origin', 'https://github.com/acme/unknown.git');
    expect((await sh(forms[2]!)).stderr).toContain('GIT_DIR is not supported');
    expect((await sh(forms[0]!)).stderr).not.toContain('GIT_DIR is not supported');
}, 60_000);

test('another checkout of the repository does not go out under the account of the device where the Organization allows the command', async () => {
    const d = await organizationDevice();
    const { sh, path } = await d.chat();
    const url = 'https://github.com/acme/app.git';
    const dir = tempDir('again');
    const made = (name: string, ...options: string[]) => {
        const at = join(dir, name);
        git(path, 'init', '-q', ...options, at);
        return at;
    };
    const clone = made('clone');
    commit(clone);
    git(clone, 'remote', 'add', 'origin', url);
    const bare = made('bare.git', '--bare');
    git(bare, 'remote', 'add', 'origin', url);
    const nested = join(path, 'nested');
    git(path, 'init', '-q', nested);
    commit(nested);
    const double = made('double');
    commit(double);
    git(double, 'remote', 'add', 'origin', 'https://github.com/acme/unknown.git');
    git(double, 'remote', 'set-url', '--push', 'origin', 'https://github.com/acme/unknown.git');
    git(double, 'remote', 'set-url', '--add', '--push', 'origin', url);
    const pushes = [
        `git -C ${clone} push origin HEAD`,
        `cd ${clone} && git push origin HEAD`,
        `git -C ${bare} push origin HEAD`,
        `git -C nested push ${url} HEAD:refs/heads/work`,
        `git -C ${double} push origin HEAD`,
    ];
    const fetches = [`git -C ${clone} fetch`, `git -C ${clone} pull origin main`];
    const isRefused = async (line: string) => {
        const { code, stderr } = await sh(line);
        expect([line, code]).not.toEqual([line, 0]);
        return [line, stderr.includes("only from the chat's own checkout")];
    };
    for (const line of [...pushes, ...fetches]) expect(await isRefused(line)).toEqual([line, true]);

    // What the Organization does not allow goes the way of the device, from every one of them.
    await d.allow(['clone', 'fetch']);
    (d.h.daemon.services.organizationGitHub as unknown as { grants: Map<string, unknown> }).grants.clear();
    for (const line of pushes) expect(await isRefused(line)).toEqual([line, false]);
    for (const line of fetches) expect(await isRefused(line)).toEqual([line, true]);
    const named = await sh(`git --git-dir=${clone}/.git push origin HEAD`);
    expect(named.stderr).not.toContain('GIT_DIR is not supported');
    expect(named.stderr).toContain('127.0.0.1');
    expect(d.organization.alive()).toEqual([]);

    // A repository that is not on GitHub.com is nobody's business, and nothing is said about it.
    git(nested, 'remote', 'add', 'origin', bare);
    const local = await sh('git -C nested push origin HEAD:refs/heads/work');
    expect(local).toMatchObject({ code: 0, stderr: expect.not.stringContaining('Organization') });
}, 60_000);

test('the default branch is changed only where merging is allowed, by a push and by Sync alike', async () => {
    const d = await organizationDevice({ operations: WITHOUT_MERGE });
    const { sh, path } = await d.chat();
    const main = d.remoteTip('main');
    git(path, 'fetch', '-q', d.bare, 'main');
    git(path, 'checkout', '-q', '--ignore-other-worktrees', '-B', 'main', 'FETCH_HEAD');
    await sh('echo more > more.txt && git add . && git commit -qm "More"');
    expect(d.remoteTip('main')).toBe(main!);
    const push = await sh('git push');
    expect(push.code).not.toBe(0);
    expect(push.stderr).toContain('Push a branch of your own');
    expect(d.remoteTip('main')).toBe(main!);
    expect(d.organization.alive()).toEqual([]);

    await sh('git checkout -q -b mine');
    expect(await sh('git push -u origin HEAD')).toMatchObject({ code: 0 });
    await sh('git checkout -q --ignore-other-worktrees main');
    await d.allow(EVERYTHING);
    expect(await sh('git push')).toMatchObject({ code: 0 });
    expect(d.remoteTip('main')).toBe(git(path, 'rev-parse', 'HEAD'));
}, 60_000);

describe('a pull request', () => {
    /** A chat with its branch on GitHub. */
    const pushed = async () => {
        const d = await organizationDevice();
        const chat = await d.chat();
        commit(chat.path);
        expect(await chat.sh('git push -u origin HEAD')).toMatchObject({ code: 0 });
        return { d, ...chat, branch: git(chat.path, 'branch', '--show-current') };
    };

    test("that was opened although the answer got lost is the chat's after the next try", async () => {
        const { d, sh, chatId, branch } = await pushed();
        d.organization.pulls.push({ number: 1, title: 'x', body: '', head: branch, base: 'main', comments: [] });
        const again = await sh('clowdy git pr-create --title "The work" --body "x"');
        expect(again.stderr).toContain('already open');
        expect(d.organization.pulls).toHaveLength(1);
        expect(listChatPullRequestLinks(d.h.store.db, chatId)).toMatchObject([
            { url: 'https://github.com/acme/app/pull/1', branch },
        ]);
    }, 60_000);

    test('is merged only at a named commit', async () => {
        const { d, sh } = await pushed();
        expect(await sh('clowdy git pr-create --title "The work" --body "x"')).toMatchObject({ code: 0 });
        const loose = await sh('clowdy git pr-merge 1 --method merge');
        expect(loose.code).not.toBe(0);
        expect(loose.stderr).toContain('--sha');
        expect(d.organization.pulls[0]!.merged).toBeUndefined();
    }, 60_000);

    test('that was merged is told as merged when the token cannot be taken back', async () => {
        const { d, sh } = await pushed();
        expect(await sh('clowdy git pr-create --title "The work" --body "x"')).toMatchObject({ code: 0 });
        d.organization.keepsTokens = true;
        expect(await sh('clowdy git pr-merge 1 --sha $(git rev-parse HEAD) --method merge')).toMatchObject({ code: 0 });
        expect(d.organization.pulls[0]!.merged).toBe(true);
    }, 60_000);
});

test('a repository under another name is refused with the reason', async () => {
    const d = await organizationDevice();
    const { sh, path } = await d.chat();
    commit(path);
    const refused = async () => {
        const push = await sh('git push -u origin HEAD');
        expect(push.code).not.toBe(0);
        expect(push.stderr).toContain('has no access to this repository');
        expect(d.organization.alive()).toEqual([]);
    };
    d.organization.renamed.set('acme/app', 'acme/moved');
    await refused();
    d.organization.renamed.clear();
    d.organization.covered.set('acme/app', 99);
    await refused();
}, 60_000);

test('only a chat of a run on this device, in this Space and of an automation that is there gets anything', async () => {
    const d = await organizationDevice();
    const { chatId, run, sh, path } = await d.chat();
    const { db } = d.f.store;
    const link = backendLinkOf(d.h.config.dataDir, d.projectId)!;
    const ask = (chat: string, runId?: string, route = 'git') =>
        backendFetch<unknown>(
            link,
            `/v1/spaces/${d.space.id}/github/${route}`,
            { ...(runId && { automationRunId: runId }) },
            {
                method: 'POST',
                contentType: 'application/json',
                payload: JSON.stringify({
                    chatId: chat,
                    folderId: d.cloudFolderId,
                    repository: 'acme/app',
                    ...(route === 'git'
                        ? { operation: 'fetch', request: 'nobody-waits' }
                        : route === 'pull-requests'
                          ? { action: { list: {} } }
                          : route === 'merge'
                            ? {
                                  number: 1,
                                  sha: 'a'.repeat(40),
                                  method: 'merge',
                                  grant: { installationId: 11, repositoryId: 22, revision: 1 },
                              }
                            : { number: 1 }),
                }),
                unreachable: 'away',
            }
        ).then(
            () => 'done',
            error => error.message as string
        );
    const NO_RUN = 'does not belong to a run';
    const before = d.organization.tokens.size;

    // Invented by whoever has the credential of the device, which may register any chat.
    await backendFetch(
        link,
        `/v1/spaces/${d.space.id}/machine-chats/invented`,
        { chatId: 'invented', ownerUserId: d.account },
        {
            method: 'PUT',
            contentType: 'application/json',
            payload: JSON.stringify({ projectId: d.projectId }),
            unreachable: 'away',
        }
    );
    for (const route of ['git', 'pull-requests', 'merge', 'merge-readiness'])
        expect([route, await ask('invented', undefined, route)]).toEqual([route, expect.stringContaining(NO_RUN)]);
    // A run that ended has the chats it reported and takes no other.
    expect(await ask('invented', run.runId)).toContain(NO_RUN);
    expect(await ask(chatId, undefined, 'pull-requests')).toBe('done');
    const used = d.organization.tokens.size;
    expect(used).toBeGreaterThan(before);

    const refusedAfter = async (sql: string, undo: string) => {
        await db.write(tx => tx.execute(sql, [run.runId]));
        expect(await ask(chatId, run.runId)).toContain(NO_RUN);
        await db.write(tx => tx.execute(undo, [run.runId]));
    };
    const automation = 'WHERE id=(SELECT "automationId" FROM automation_runs WHERE id=$1)';
    await refusedAfter(
        `UPDATE automations SET "deletedAt"=5 ${automation}`,
        `UPDATE automations SET "deletedAt"=NULL ${automation}`
    );
    const second = await db.write(tx => d.f.store.createSpace(tx, d.f.client.principal, d.org.id, 'Second'));
    await refusedAfter(
        `UPDATE automation_runs SET "spaceId"='${second.id}' WHERE id=$1`,
        `UPDATE automation_runs SET "spaceId"='${d.space.id}' WHERE id=$1`
    );
    expect(d.organization.tokens.size).toBe(used);
    commit(path);
    expect(await sh('git push -u origin HEAD')).toMatchObject({ code: 0 });
}, 60_000);

test('a thread that is opened in the chat of a finished run works as that chat', async () => {
    const d = await organizationDevice({
        script: async function* (turn) {
            yield { type: 'session', sessionId: `s-${turn.number}` };
            yield* turn.call('automation_done', { result: 'Done' });
            yield { type: 'done' };
        },
    });
    const c = await cloudAutomations({ on: d });
    const automation = await c.create({ flow: [{ agent: 'work', do: 'Do the work' }] });
    const run = await c.until((await c.start(automation.id)).id, ({ finishedAt }) => finishedAt !== undefined);
    const { chatId } = run.steps[0]!;
    const { chatId: thread } = await d.start();
    await waitFor(() => d.engine.turns.length > 1 || undefined, 'the turn');
    const { sh, path } = await d.shell(thread);
    commit(path);
    expect((await sh('git push -u origin HEAD')).stderr).toContain('does not belong to a run');
    d.h.store.db.query('UPDATE chats SET parent_chat_id=? WHERE id=?').run(chatId!, thread);
    expect(await sh('git push -u origin HEAD')).toMatchObject({ code: 0 });
}, 60_000);
