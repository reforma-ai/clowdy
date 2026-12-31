import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { actingFor } from '../src/actor';
import { machineOwner } from '../src/backend/worker/machineOwner';
import { WorkerStore } from '../src/backend/worker/store';
import { openDatabase } from '../src/db/connection';
import { unavailable } from '../src/errors';
import { CommitIdentity, missingIdentity, standInFile } from '../src/git/commitIdentity';
import { gitHubAccessError } from '../src/github/access';
import { GitHubAppError } from '../src/github/appAuth';
import { closeFixtures, fixture } from './backend-workspace-fixture';
import { repository as checkout, commitFile } from './gitRepos';
import { cleanTempDirs, git, tempDir } from './helpers';

import type { ChatOwner } from '../src/actor';
import type { MemberProfile } from '../src/db/memberProfiles';
import type { GitHubApi } from '../src/github/api';

const VARIABLES = [
    'GIT_CONFIG_GLOBAL',
    'GIT_CONFIG_NOSYSTEM',
    'GIT_CONFIG_SYSTEM',
    'GIT_AUTHOR_NAME',
    'GIT_AUTHOR_EMAIL',
    'GIT_COMMITTER_NAME',
    'GIT_COMMITTER_EMAIL',
    'EMAIL',
] as const;
let saved: Record<string, string | undefined>;
let config: string;

beforeEach(() => {
    saved = Object.fromEntries(VARIABLES.map(name => [name, process.env[name]]));
    for (const name of VARIABLES) delete process.env[name];
    config = join(tempDir('identity-config'), 'gitconfig');
    writeFileSync(config, '');
    process.env.GIT_CONFIG_GLOBAL = config;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
});

afterEach(async () => {
    await closeFixtures();
    for (const name of VARIABLES) {
        if (saved[name] === undefined) delete process.env[name];
        else process.env[name] = saved[name];
    }
});

afterAll(cleanTempDirs);

const OCTO = { id: 42, login: 'octo', name: 'Octo Cat' };
const OCTO_GIT = { name: 'Octo Cat', email: '42+octo@users.noreply.github.com' };
const ADA: MemberProfile = { name: 'Ada', email: 'ada@example.com' };
const signedOut = () => gitHubAccessError(new GitHubAppError('login_required'));

function setup({ github = OCTO as unknown, account = ADA as MemberProfile | null | undefined, at = '' } = {}) {
    const state = { github, account, asked: 0, now: 0, answered: Promise.resolve() };
    const db = openDatabase(join(tempDir('identity-db'), 'clowdy.db'));
    const file = at || join(tempDir('identity-file'), 'author', 'gitconfig');
    const api = {
        account: async (run: (call: unknown) => Promise<unknown>) => {
            state.asked++;
            const answer = state.github;
            await state.answered;
            if (answer instanceof Error) throw answer;
            return run(async () => ({ status: 200, body: answer, rateLimited: false }));
        },
    } as unknown as GitHubApi;
    const make = () =>
        new CommitIdentity({
            db,
            file,
            github: api,
            account: async () => state.account,
            now: () => state.now,
            waitMs: 50,
        });
    return { db, file, state, make, identity: make() };
}

/** A repository with no identity of its own, and the author and committer of a commit made in it with `env`. */
function repository(...lines: string[]) {
    const cwd = join(tempDir('identity-repo'), 'repo');
    mkdirSync(cwd);
    const git = (args: string[], env: Record<string, string> = {}) =>
        Bun.spawnSync(['git', '-c', 'user.useConfigOnly=true', ...args], { cwd, env: { ...process.env, ...env } });
    git(['init', '-q']);
    for (const line of lines) git(['config', ...line.split('=')]);
    const commit = (env: Record<string, string>) => {
        const run = git(['commit', '-q', '--allow-empty', '-m', 'One'], env);
        if (run.exitCode !== 0) return run.stderr.toString();
        return git(['log', '-1', '--format=%an <%ae> %cn <%ce>']).stdout.toString().trim();
    };
    const read = (key: string, env: Record<string, string>) => git(['config', key], env).stdout.toString().trim();
    return { cwd, commit, read };
}

const twice = ({ name, email }: MemberProfile) => `${name} <${email}> ${name} <${email}>`;

describe('CommitIdentity', () => {
    test('commits as the connected GitHub account where git has nobody', async () => {
        const { identity } = setup();
        const { commit } = repository();

        expect(missingIdentity(commit({}))?.details).toEqual({ reason: 'commit_author_missing' });
        expect(commit(await identity.envForWrite())).toBe(twice(OCTO_GIT));
        expect(await identity.read()).toEqual({ identity: OCTO_GIT, source: 'github' });
        expect(readFileSync(config, 'utf8')).toBe('');
    });

    test('takes the Clowdy account without GitHub, and nobody without either', async () => {
        const clowdy = setup({ github: signedOut() });
        expect(await clowdy.identity.read()).toEqual({ identity: ADA, source: 'clowdy' });

        const nobody = setup({ github: signedOut(), account: null });
        expect(await nobody.identity.read()).toEqual({});
        expect(missingIdentity(repository().commit(await nobody.identity.envForWrite()))).toBeDefined();
    });

    test('hands git nothing where it has an identity, and asks no account', async () => {
        const { identity, state } = setup();
        writeFileSync(config, '[user]\n\tname = Max\n\temail = max@example.com\n');

        expect(await identity.envForWrite()).toEqual({});
        expect(await identity.read()).toEqual({ identity: { name: 'Max', email: 'max@example.com' }, source: 'git' });
        identity.prepare();
        expect(state.asked).toBe(0);
    });

    test('gives way to whatever git is told, in any repository a run works in and also later', async () => {
        const { identity } = setup();
        const env = await identity.envForWrite();

        expect(repository('user.email=work@example.com').commit(env)).toStartWith('Octo Cat <work@example.com>');
        expect(repository('author.name=Writer', 'author.email=writer@example.com').commit(env)).toBe(
            `Writer <writer@example.com> ${OCTO_GIT.name} <${OCTO_GIT.email}>`
        );
        const work = repository();
        const included = join(tempDir('identity-include'), 'work');
        writeFileSync(included, '[user]\n\tname = Work\n\temail = work@example.com\n');
        writeFileSync(config, `[includeIf "gitdir:${work.cwd}/"]\n\tpath = ${included}\n`);
        expect(work.commit(env)).toBe(twice({ name: 'Work', email: 'work@example.com' }));
        expect(repository().commit(env)).toBe(twice(OCTO_GIT));

        await identity.save({ name: 'Max', email: 'max@example.com' });
        expect(repository().commit(env)).toBe(twice({ name: 'Max', email: 'max@example.com' }));
    });

    test("keeps the system's own configuration, unless the environment turns it off", async () => {
        const { identity } = setup({ github: { ...OCTO, name: 'Octo "\\" Cat' } });
        const system = join(tempDir('identity system'), 'gitconfig');
        writeFileSync(system, '[core]\n\tpager = mine\n[user]\n\tname = System\n');
        process.env.GIT_CONFIG_SYSTEM = system;
        const { commit, read } = repository();

        expect(commit(await identity.envForWrite())).toStartWith('Octo "\\" Cat <');

        delete process.env.GIT_CONFIG_NOSYSTEM;
        const env = await identity.envForWrite();
        expect(read('core.pager', env)).toBe('mine');
        expect(commit(env)).toStartWith(`System <${OCTO_GIT.email}>`);

        // What a daemon started from one of its own runs inherits is not the machine's.
        Object.assign(process.env, env);
        expect((await identity.read()).source).toBe('github');
    });

    test('leaves EMAIL to git', async () => {
        const { identity } = setup();
        process.env.EMAIL = 'env@example.com';

        expect(repository().commit(await identity.envForWrite())).toStartWith('Octo Cat <env@example.com>');
    });

    test('reaches a run that started before the accounts answered', async () => {
        const { identity, state } = setup();
        let answer = () => {};
        state.answered = new Promise(resolve => {
            answer = resolve;
        });
        const env = identity.env();
        const { commit } = repository();
        expect(missingIdentity(commit(env))).toBeDefined();
        // A write does not wait for an account longer than it may.
        await identity.envForWrite();

        answer();
        await identity.refresh();
        expect(commit(env)).toBe(twice(OCTO_GIT));
    });

    test('keeps the last answer offline and through a sign-in, and drops it when GitHub is disconnected', async () => {
        const { identity, make, state } = setup();
        await identity.read();

        state.github = unavailable('GitHub did not answer');
        state.account = undefined;
        const next = make();
        expect(await next.read()).toEqual({ identity: OCTO_GIT, source: 'github' });
        next.gitHubChanged();
        expect(repository().commit(await next.envForWrite())).toBe(twice(OCTO_GIT));

        state.github = signedOut();
        next.gitHubChanged();
        expect(await next.read()).toEqual({ identity: ADA, source: 'clowdy' });
    });

    test('asks again when the connection changes while GitHub answers', async () => {
        const { identity, state } = setup();
        let answer = () => {};
        state.answered = new Promise(resolve => {
            answer = resolve;
        });
        const asked = identity.refresh();
        state.github = { id: 7, login: 'other', name: 'Other' };
        identity.gitHubChanged();
        answer();
        await asked;

        expect((await identity.read()).identity?.name).toBe('Other');
        expect(state.asked).toBe(2);
    });

    test('asks an account that did not answer again after a minute, not at every write', async () => {
        const { identity, state } = setup({ github: unavailable('down') });
        const { commit } = repository();

        expect(commit(await identity.envForWrite())).toBe(twice(ADA));
        await identity.envForWrite();
        expect(state.asked).toBe(1);

        state.now = 61_000;
        state.github = OCTO;
        expect(commit(await identity.envForWrite())).toBe(twice(OCTO_GIT));
    });

    test('takes the account the machine is paired with now, and nobody once it is paired with none', async () => {
        const { identity, state } = setup({ github: signedOut(), account: null });
        const { commit } = repository();
        await identity.envForWrite();

        state.account = ADA;
        identity.accountsChanged();
        expect(commit(await identity.envForWrite())).toBe(twice(ADA));

        state.account = null;
        state.now = 61_000;
        expect(missingIdentity(commit(await identity.envForWrite()))).toBeDefined();
    });

    test("puts what a run wrote into the system's configuration where it was meant to be", async () => {
        const { identity, state } = setup();
        const system = join(tempDir('identity-system'), 'gitconfig');
        process.env.GIT_CONFIG_SYSTEM = system;
        const env = await identity.envForWrite();
        const { cwd, commit } = repository();
        for (const value of ['one', 'two'])
            Bun.spawnSync(['git', 'config', '--system', '--add', 'filter.lfs.clean', value], {
                cwd,
                env: { ...process.env, ...env },
            });

        state.now = 61_000;
        expect(commit(await identity.envForWrite())).toBe(twice(OCTO_GIT));
        const written = readFileSync(system, 'utf8');
        expect(written).toBe('[filter "lfs"]\n\tclean = one\n\tclean = two\n');
    });

    test.if(process.platform === 'linux' && process.getuid?.() === 0)(
        'lets a program that root starts as another user read its configuration',
        async () => {
            const at = standInFile(join(tempDir('identity-root'), 'data'));
            const { identity } = setup({ at });
            await identity.read();
            const said = spawnSync('git', ['var', 'GIT_AUTHOR_IDENT'], {
                cwd: '/',
                uid: 65_534,
                env: { PATH: process.env.PATH, HOME: '/', ...identity.env() },
            });
            expect(said.stdout.toString()).toStartWith(`${OCTO_GIT.name} <${OCTO_GIT.email}>`);
        }
    );

    test('stays quiet when the daemon stops while the accounts answer', async () => {
        const { db, identity } = setup();
        const asked = identity.refresh();
        db.close();
        await asked;
    });

    test('saves an author in the configuration of git', async () => {
        const { identity } = setup();

        expect(await identity.save({ name: ' Max ', email: 'max@example.com ' })).toEqual({
            identity: { name: 'Max', email: 'max@example.com' },
            source: 'git',
        });
        expect(repository().commit({})).toStartWith('Max <max@example.com>');
        for (const bad of [
            { name: 'Max', email: 'nope' },
            { name: '', email: 'max@example.com' },
            { name: 'Max <x>', email: 'max@example.com' },
            { name: '--unset', email: 'max@example.com' },
        ])
            await expect(identity.save(bad)).rejects.toThrow('Enter a');
    });
});

test('tells only the owner to add an author, and only for what git itself says', () => {
    const said = 'Committer identity unknown\n\n*** Please tell me who you are.\n';

    expect(missingIdentity(said)?.details).toEqual({ reason: 'commit_author_missing' });
    expect(missingIdentity(`remote: ${said}`)).toBeUndefined();
    const member = actingFor(false, () => missingIdentity(said), { backendId: 'b', userId: 'u' } as ChatOwner);
    expect(member?.details).toBeUndefined();
    expect(member?.message).toContain('Ask the owner');
});

test('a machine that is paired with no backend belongs to no account', async () => {
    const store = new WorkerStore(tempDir('identity-worker'));
    expect(await machineOwner(store)).toBeNull();
    store.db.close();
});

test('merges on a paired machine where git has nobody, as the account the machine belongs to', async () => {
    const f = await fixture();
    const { path } = checkout();
    for (const key of ['user.name', 'user.email']) git(path, 'config', '--unset', key);
    git(path, 'switch', '-q', '-c', 'work');
    commitFile(path, 'work.txt');
    git(path, 'switch', '-q', 'main');
    commitFile(path, 'main.txt');
    git(path, 'switch', '-q', 'work');

    const { project } = f.h.ok('project.add', { folders: [path] });
    const merge = async (body: Record<string, unknown>) => {
        const response = await f.h.fetch(`/v1/projects/${project.id}/git/merge`, {
            method: 'POST',
            body: JSON.stringify({
                folderId: project.folders[0].id,
                direction: 'from',
                current: 'work',
                branch: 'main',
                ...body,
            }),
        });
        return { status: response.status, body: await response.json() };
    };
    const { body: plan } = await merge({ action: 'preview' });
    const { sourceCommit, targetCommit } = plan;
    const run = { action: 'merge', sourceCommit, targetCommit };

    process.env.GIT_CONFIG_COUNT = '1';
    process.env.GIT_CONFIG_KEY_0 = 'user.useConfigOnly';
    process.env.GIT_CONFIG_VALUE_0 = 'true';
    try {
        expect(await merge(run)).toMatchObject({
            status: 409,
            body: { error: { details: { reason: 'commit_author_missing' } } },
        });

        await f.store.db.write(tx =>
            tx.execute('INSERT INTO account_emails VALUES ($1,$2,$3)', [f.user.id, 'owner@example.org', Date.now()])
        );
        f.h.daemon.services.commitIdentity.gitHubChanged();
        expect(await merge(run)).toMatchObject({ status: 200, body: { state: 'done' } });
        expect(git(path, 'log', '-1', '--format=%ae %ce')).toBe('owner@example.org owner@example.org');

        const read = await f.h.fetch('/v1/git-identity');
        expect(await read.json()).toMatchObject({ identity: { email: 'owner@example.org' }, source: 'clowdy' });
        const through = await f.remote(f.client.token, 'git-identity');
        expect(await through.json()).toMatchObject({ source: 'clowdy' });
    } finally {
        for (const name of ['COUNT', 'KEY_0', 'VALUE_0']) delete process.env[`GIT_CONFIG_${name}`];
    }
});
