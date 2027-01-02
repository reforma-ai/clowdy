import { afterAll, afterEach, describe, expect, test } from 'bun:test';

import { backendFetch, backendLinkOf } from '../src/backend/client';
import { executeCommandAsync } from '../src/commands';
import { closeFixtures } from './backend-workspace-fixture';
import { cleanTempDirs, command, git, waitFor } from './helpers';
import { organizationDevice } from './organization-github-fixture';

import type { ActorContext } from '../src/actor';
import type { OrganizationDevice } from './organization-github-fixture';

afterEach(closeFixtures);
afterAll(cleanTempDirs);

/** A commit past the agent's own git, which would push it right away. */
const commit = (path: string) => git(path, 'commit', '-q', '--allow-empty', '-m', 'More work');

/** What the device asks Cloud for the Git of a chat, with what a test changes in it. */
function asks(d: OrganizationDevice, chatId: string) {
    const link = backendLinkOf(d.h.config.dataDir, d.projectId)!;
    return (changes: Record<string, unknown> = {}, spaceId: string = d.space.id, route = 'git') =>
        backendFetch<unknown>(
            link,
            `/v1/spaces/${spaceId}/github/${route}`,
            {},
            {
                method: 'POST',
                contentType: 'application/json',
                payload: JSON.stringify({
                    chatId,
                    folderId: d.cloudFolderId,
                    repository: 'acme/app',
                    ...(route === 'git' ? { operation: 'push', request: 'nobody-waits', branch: 'work' } : {}),
                    ...changes,
                }),
                unreachable: 'away',
            }
        ).then(
            () => 'done',
            error => error.message as string
        );
}

describe('what GitHub or the Organization does not allow', () => {
    test('a repository outside the installation, a revoked or suspended one and a lost permission are told apart', async () => {
        const d = await organizationDevice();
        const { sh, path } = await d.chat();
        const branch = git(path, 'branch', '--show-current');
        const { organization } = d;
        commit(path);

        const refusedFor = async (words: string) => {
            for (const line of ['git push', 'git fetch']) {
                const answer = await sh(line);
                expect(answer.code).not.toBe(0);
                expect(answer.stderr).toContain(words);
                // Nothing else was tried in its place.
                expect(answer.stderr).not.toContain('127.0.0.1');
            }
            expect(d.remoteTip(branch)).toBeUndefined();
            expect(organization.alive()).toEqual([]);
        };
        organization.covered.delete('acme/app');
        await refusedFor('has no access to this repository');
        organization.covered.set('acme/app', 22);
        organization.isInstalled = false;
        await refusedFor('no longer installed');
        organization.isInstalled = true;
        organization.installation.suspended_at = '2027-01-01T00:00:00Z';
        await refusedFor('no longer installed');
        organization.installation.suspended_at = null;
        organization.installation.permissions.contents = 'read';
        const push = await sh('git push');
        expect(push.stderr).toContain('lacks a permission');
        organization.installation.permissions.contents = 'write';

        expect(await sh('git push')).toMatchObject({ code: 0 });
        expect(d.remoteTip(branch)).toBe(git(path, 'rev-parse', 'HEAD'));
    }, 60_000);

    test('a merge the Organization does not allow is refused, and a repository it does not name goes the way of the device', async () => {
        const d = await organizationDevice({ operations: ['clone', 'fetch', 'push', 'create_pull_request'] });
        const { sh, path } = await d.chat();
        commit(path);
        expect(await sh('git push')).toMatchObject({ code: 0 });
        expect(await sh('clowdy git pr-create --title "The work" --body "x"')).toMatchObject({ code: 0 });
        const merge = await sh('clowdy git pr-merge 1 --method merge');
        expect(merge.code).not.toBe(0);
        expect(merge.stderr).toContain('not allowed to merge pull requests here');
        expect(d.organization.pulls[0]!.merged).toBeUndefined();

        // Another chat has to read anew what is allowed.
        const other = await organizationDevice({ operations: [] });
        await other.allow(['push'], 'acme/other');
        const chat = await other.chat();
        commit(chat.path);
        const calls = other.organization.calls.length;
        const push = await chat.sh('git push -u origin HEAD');
        expect(push.code).not.toBe(0);
        expect(push.stderr).toContain('so git uses the sign-in of this device');
        expect(push.stderr).toContain('127.0.0.1');
        expect(other.organization.calls).toHaveLength(calls);
    }, 60_000);
});

test('Cloud refuses another Space, another repository, a chat of a person, a chat it does not know and a device that lost its access', async () => {
    const d = await organizationDevice();
    const { chatId } = await d.chat();
    const { store } = d.f;
    const ask = asks(d, chatId);
    const minted = () => d.organization.tokens.size;
    const before = minted();

    // Another Space of the Organization, and a Space of another Organization.
    const [second, foreign] = await store.db.write(async tx => {
        const org = await store.createTeam(tx, d.f.admin.principal, 'Strangers', d.dan.user.id);
        return [
            await store.createSpace(tx, d.f.client.principal, d.org.id, 'Second'),
            await store.createSpace(
                tx,
                { backendId: store.backendId, kind: 'client', userId: d.dan.user.id },
                org.id,
                'Foreign'
            ),
        ];
    });
    expect(await ask({ branch: undefined })).not.toBe('done');
    expect(await ask({}, second.id)).toContain('not registered in the Space');
    expect(await ask({}, foreign.id)).toContain('may no longer work for the automations of this Space');

    expect(await ask({ repository: 'acme/other' })).toContain('not the repository of that folder');
    expect(await ask({ folderId: 'another-folder' })).toContain('not the repository of that folder');
    expect(await ask({ chatId: 'unheard-of' })).toContain('not registered in the Space');

    const giveTo = (userId: string) =>
        store.db.write(tx => tx.execute('UPDATE machine_chats SET "ownerUserId"=$1 WHERE id=$2', [userId, chatId]));
    await giveTo(d.bob.user.id);
    expect(await ask()).toContain('Only the chats of the Automations account');
    expect(await ask({ action: { list: {} } }, d.space.id, 'pull-requests')).toContain(
        'Only the chats of the Automations account'
    );
    await giveTo(d.account);

    await store.db.write(tx =>
        store.resourceAccess.removeAccess(tx, d.f.client.principal, d.org.id, 'machine', d.machineId)
    );
    expect(await ask()).toContain('may no longer work for the automations of this Space');
    expect(minted()).toBe(before);
}, 60_000);

test('a token that ends in the middle of a push is told, and the next push has a new one', async () => {
    const d = await organizationDevice();
    const { sh, path } = await d.chat();
    const branch = git(path, 'branch', '--show-current');
    commit(path);
    let isFirst = true;
    d.organization.onGit = (request, token) => {
        // The refs were read with it, and then it is over before the commits are sent.
        if (isFirst && request.path.endsWith('/git-receive-pack')) {
            isFirst = false;
            token.isOver = true;
        }
    };
    const push = await sh('git push');
    expect(push.code).not.toBe(0);
    expect(push.stderr).toContain('did not take the access of the Organization to acme/app');
    expect(push.stderr).toContain('Run the command again');
    expect(d.remoteTip(branch)).toBeUndefined();

    expect(await sh('git push')).toMatchObject({ code: 0 });
    expect(d.remoteTip(branch)).toBe(git(path, 'rev-parse', 'HEAD'));
    expect(d.organization.alive()).toEqual([]);
}, 60_000);

test('two chats push at once, each with a token of its own', async () => {
    const d = await organizationDevice();
    const chats = [await d.chat(), await d.chat()];
    for (const { path } of chats) commit(path);
    // Neither goes on before both are at work.
    const together = Promise.withResolvers<void>();
    const seen = new Set<unknown>();
    d.organization.onGit = (_request, token) => {
        seen.add(token);
        if (seen.size === 2) together.resolve();
        return Promise.race([together.promise, Bun.sleep(10_000)]);
    };
    const pushed = await Promise.all(chats.map(({ sh }) => sh('git push')));
    expect(pushed.map(({ code }) => code)).toEqual([0, 0]);
    expect(seen.size).toBe(2);
    for (const { path } of chats)
        expect(d.remoteTip(git(path, 'branch', '--show-current'))).toBe(git(path, 'rev-parse', 'HEAD'));
    expect(d.organization.alive()).toEqual([]);
}, 60_000);

test('the chats of the owner and of a member keep their own git', async () => {
    const d = await organizationDevice();
    const calls = d.organization.calls.length;
    const own = async (actor: ActorContext, name: string) => {
        const { chatId, path } = await d.worktree(actor, name);
        await executeCommandAsync(
            d.h.daemon.services,
            command('chat.send', { chatId, text: 'Do it', engine: 'fake' } as never),
            actor
        );
        await waitFor(() => (d.engine.turns.some(({ cwd }) => cwd === path) ? true : undefined), 'the turn');
        const { sh, env } = await d.shell(chatId);
        expect(env.CLOWDY_GIT_CARRY).toBeUndefined();
        const push = await sh('git push -u origin HEAD');
        expect(push.code).not.toBe(0);
        // Its own git went to GitHub.com, and nothing was said of an Organization.
        expect(push.stderr).toContain('127.0.0.1');
        expect(push.stderr).not.toContain('Organization');
        const list = await sh('clowdy git pr-list');
        expect(list.stderr).not.toContain('Organization');
    };
    await own(d.actors.owner, 'owners-work');
    await own(d.actors.member, 'members-work');
    expect(d.organization.calls).toHaveLength(calls);
}, 60_000);
