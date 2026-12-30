import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { executeCommandAsync } from '../src/commands';
import { readMemberProfile, saveMemberProfile } from '../src/db/memberProfiles';
import { closeFixtures } from './backend-workspace-fixture';
import { cleanTempDirs, command, git, ScriptEngine, scriptEngines, waitFor } from './helpers';
import { json, type SharedDevice, sharedDevice } from './shared-device-fixture';

import type { ActorContext } from '../src/actor';

afterEach(closeFixtures);
afterAll(cleanTempDirs);

const BOB = 'Bob Member <bob@example.org>';
const OWNER = 'Owner <owner@example.com>';

/** Who the last commit is by and of, and whether it has a signature. */
const last = (cwd: string, ref = 'HEAD') => {
    const [author, committer] = git(cwd, 'log', '-1', '--format=%an <%ae>%n%cn <%ce>', ref).split('\n');
    return { author, committer, signed: git(cwd, 'cat-file', 'commit', ref).includes('\ngpgsig ') };
};
const byBob = { author: BOB, committer: BOB, signed: false };
const byOwner = { author: OWNER, committer: OWNER, signed: true };

const engine = () =>
    new ScriptEngine(async function* ({ number }) {
        yield { type: 'session', sessionId: `s-${number}` };
        yield { type: 'done', result: 'Done.' };
    });

/** What a shell of the agent's or of the terminal has: the daemon's environment with the device's own git configuration, and what the daemon adds. */
function commitIn(d: SharedDevice, cwd: string, added: Record<string, string>, ...options: string[]) {
    const run = Bun.spawnSync(['git', 'commit', '-q', '--allow-empty', '-m', 'By hand', ...options], {
        cwd,
        env: { ...process.env, ...d.personal, ...added },
        stderr: 'pipe',
    });
    return { code: run.exitCode, stderr: run.stderr.toString() };
}

async function agentEnv(d: SharedDevice, scripted: ScriptEngine, actor: ActorContext, chatId: string) {
    const before = scripted.turns.length;
    const sent = await executeCommandAsync(
        d.h.daemon.services,
        command('chat.send', { chatId, text: 'Commit it' }),
        actor
    );
    expect(sent.ok).toBe(true);
    await waitFor(() => scripted.turns.length > before, 'the turn started');
    return scripted.turns.at(-1)!.env ?? {};
}

function terminalEnv(d: SharedDevice, actor: ActorContext) {
    const { services } = d.h.daemon;
    const project = d.projectOf();
    const terminal = services.terminals.create(
        project,
        { projectId: project.id, folderId: project.folders[0]!.id, cols: 80, rows: 24 },
        undefined,
        undefined,
        undefined,
        actor
    );
    return services.terminals.require(terminal.id, actor).spec.env;
}

describe('commits on a shared device', () => {
    test('a member is the author and committer in all three ways, unsigned, and the owner signs as before', async () => {
        const scripted = engine();
        const d = await sharedDevice('native', { signing: true, engines: scriptEngines(scripted) });

        for (const who of ['member', 'owner'] as const) {
            const expected = who === 'member' ? byBob : byOwner;
            const own = await d.worktree(d.actors[who], `${who}-work`);
            const place = { folderId: d.folderId, workspaceId: own.workspaceId };

            writeFileSync(join(own.path, 'button.txt'), 'x');
            const made = await d.ask[who](
                `${d.P}/git/commit`,
                json({ ...place, paths: ['button.txt'], message: 'From the button' })
            );
            expect(made.status).toBe(200);
            expect(last(own.path)).toEqual(expected);

            const agent = await agentEnv(d, scripted, d.actors[who], own.chatId);
            expect(commitIn(d, own.path, agent)).toEqual({ code: 0, stderr: '' });
            expect(last(own.path)).toEqual(expected);

            const terminal = terminalEnv(d, d.actors[who]);
            expect(commitIn(d, own.path, terminal)).toEqual({ code: 0, stderr: '' });
            expect(last(own.path)).toEqual(expected);

            // Asked for a signature outright, a member's git has no key to make one with.
            const forced = commitIn(d, own.path, agent, '-S');
            if (who === 'member') expect(forced.code).not.toBe(0);
            else expect(forced.code).toBe(0);
        }
    }, 40_000);

    test('merges the daemon makes for a member are theirs, and an amended commit keeps its author', async () => {
        const d = await sharedDevice('native', { signing: true });
        const own = await d.worktree(d.actors.member, 'own');
        const place = { folderId: d.folderId, workspaceId: own.workspaceId };
        git(d.path, 'commit', '-q', '--allow-empty', '-m', 'On main');
        git(d.path, 'push', '-q', 'origin', 'main');

        expect(await d.ask.member(`${d.P}/git/update`, json(place))).toMatchObject({ body: { merged: true } });
        expect(last(own.path)).toEqual(byBob);

        // What the member amends stays the author's own.
        writeFileSync(join(own.path, 'a.txt'), 'x');
        git(own.path, 'add', '.');
        git(own.path, 'commit', '-q', '-m', 'Of somebody else');
        const env = { ...process.env, ...d.personal, ...terminalEnv(d, d.actors.member) } as Record<string, string>;
        Bun.spawnSync(['git', 'commit', '-q', '--amend', '-m', 'Amended'], { cwd: own.path, env });
        expect(last(own.path)).toMatchObject({ author: 'Test <test@example.com>', committer: BOB });
    }, 40_000);

    test('the first commit of a repository a member makes is theirs', async () => {
        const d = await sharedDevice('native');
        rmSync(join(d.path, '.git'), { recursive: true });
        expect((await d.ask.member(`${d.P}/git/init`, json({ folderId: d.folderId }))).status).toBe(200);
        expect(last(d.path)).toEqual(byBob);
    }, 40_000);

    test('without an email in the account the device keeps its own identity, still unsigned, and a name that changed is taken', async () => {
        const d = await sharedDevice('native', { signing: true });
        const member = { backendId: d.f.backendId, userId: d.bob.user.id };
        const own = await d.worktree(d.actors.member, 'own');
        const commit = async (file: string) => {
            writeFileSync(join(own.path, file), 'x');
            const place = { folderId: d.folderId, workspaceId: own.workspaceId };
            const made = await d.ask.member(
                `${d.P}/git/commit`,
                json({ ...place, paths: [file], message: 'From the button' })
            );
            expect(made.status).toBe(200);
            return last(own.path);
        };
        expect(await commit('one.txt')).toEqual(byBob);
        expect(readMemberProfile(d.h.store.db, member)).toEqual({ name: 'Bob Member', email: 'bob@example.org' });

        await d.f.store.db.write(tx =>
            tx.execute('UPDATE users SET name=$1 WHERE id=$2', ['Bob\n<x> New', member.userId])
        );
        expect(await commit('two.txt')).toMatchObject({ author: 'Bobx New <bob@example.org>' });

        await d.f.store.db.write(tx => tx.execute('DELETE FROM account_emails WHERE "userId"=$1', [member.userId]));
        expect(await commit('three.txt')).toEqual({ author: OWNER, committer: OWNER, signed: false });
        expect(readMemberProfile(d.h.store.db, member)).toBeUndefined();
    }, 40_000);

    test('a client cannot say who it is: only the backend does', async () => {
        const d = await sharedDevice('native');
        const own = await d.worktree(d.actors.member, 'own');
        writeFileSync(join(own.path, 'a.txt'), 'x');
        const profile = { name: 'Owner', email: 'owner@example.com' };
        const refused = await d.ask.member(
            `${d.P}/git/commit`,
            json({ folderId: d.folderId, workspaceId: own.workspaceId, paths: ['a.txt'], message: 'x', profile })
        );
        expect(refused.status).toBe(400);
        saveMemberProfile(d.h.store.db, { backendId: 'another', userId: d.bob.user.id }, profile);
        await d.ask.member('snapshot');
        expect(readMemberProfile(d.h.store.db, { backendId: d.f.backendId, userId: d.bob.user.id })?.name).toBe(
            'Bob Member'
        );
    }, 40_000);
});
