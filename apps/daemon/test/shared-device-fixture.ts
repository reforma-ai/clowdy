import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';

import { LOCAL_OWNER_ACTOR, memberActor } from '../src/actor';
import { executeCommandAsync } from '../src/commands';
import { getProject } from '../src/db/projects';
import { WriteEnvironment } from '../src/git/writeEnv';
import { cleanup, confirmFixtureClient, fixture } from './backend-workspace-fixture';
import { type GitHubGitServer, startGitHubGit } from './gitHubGitServer';
import { FakeGitHub } from './githubFake';
import { command, git, makeRepo, tempDir } from './helpers';

import type { ActorContext } from '../src/actor';
import type { BackendServeOptions } from '../src/backend/server';
import type { BackendStore } from '../src/backend/store';
import type { DaemonOptions } from '../src/daemon';
import type { GitHubAppAuth } from '../src/github/appAuth';

export type Mode = 'native' | 'app';

export const json = (body: unknown, method = 'POST'): RequestInit => ({
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
});

/** A git configuration of the owner's own, with an identity and, with `signing`, an SSH key that signs every commit. */
function ownersGit(signing: boolean) {
    const home = tempDir('owner-home');
    const file = join(home, '.gitconfig');
    let config = '[user]\n\tname = Owner\n\temail = owner@example.com\n[init]\n\tdefaultBranch = main\n';
    if (signing) {
        const key = join(home, 'signing');
        const made = Bun.spawnSync(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', key], { env: process.env });
        if (made.exitCode !== 0) throw new Error('No signing key was made');
        config += `\tsigningkey = ${key}.pub\n[gpg]\n\tformat = ssh\n[commit]\n\tgpgsign = true\n`.replace(
            '\tsigningkey',
            '[user]\n\tsigningkey'
        );
    }
    writeFileSync(file, config);
    return { HOME: home, GIT_CONFIG_GLOBAL: file, GIT_CONFIG_NOSYSTEM: '1', SHELL: '/usr/bin/true' };
}

/**
 * A device its owner (Alice, the fixture's own client) shares with an Organization Bob is a member of, through a real backend and tunnel. The project of the shared Space has
 * the repository `acme/app`: natively a bare repository on the disk, in App mode GitHub.com, played by a local server that wants the App's token.
 */
export async function sharedDevice(
    mode: Mode,
    {
        signing = false,
        open = false,
        netrc = false,
        gitDir,
        backend: serve,
        gitServer,
        openStore,
        ...options
    }: DaemonOptions & {
        signing?: boolean;
        /** Reads need no sign-in, as of a public repository. */
        open?: boolean;
        /** `~/.netrc` of the device has a sign-in of another account for the server. */
        netrc?: boolean;
        /** A folder with a `git` that the daemon's writes find first. */
        gitDir?: string;
        /** What Cloud is started with. */
        backend?: BackendServeOptions;
        /** Stands in for GitHub.com in place of the server of this fixture. */
        gitServer?: GitHubGitServer;
        /** Where Cloud keeps its data, SQLite without it. */
        openStore?: (directory: string) => Promise<BackendStore>;
    } = {}
) {
    const github = new FakeGitHub();
    const server = gitServer ?? startGitHubGit({ open, ...(netrc && { other: 'netrc_account_password' }) });
    cleanup.push(() => server.stop());
    const personal: Record<string, string> = ownersGit(signing);
    if (netrc)
        writeFileSync(
            join(personal.HOME!, '.netrc'),
            'machine 127.0.0.1\nlogin other\npassword netrc_account_password\n',
            { mode: 0o600 }
        );
    const writes = { ...personal, ...(gitDir && { PATH: `${gitDir}${delimiter}${process.env.PATH}` }) };
    const f = await fixture(
        {
            gitEnvironment: new WriteEnvironment({ env: () => ({ ...process.env, ...writes }) }),
            githubApp: github.tokens as GitHubAppAuth,
            githubGitServer: server.url,
            ...options,
        },
        serve,
        openStore
    );
    const { store: backend } = f;
    const bob = await backend.db.write(tx => backend.createUser(tx, f.admin.principal, 'Bob Member'));
    const carol = await backend.db.write(tx => backend.createUser(tx, f.admin.principal, 'Carol'));
    const setup = await backend.db.write(async tx => {
        const org = await backend.createTeam(tx, f.admin.principal, 'Shared', f.user.id);
        for (const { user } of [bob, carol])
            await backend.setMembership(tx, f.admin.principal, org.id, user.id, 'member');
        const space = await backend.createSpace(tx, f.client.principal, org.id, 'Shared');
        await backend.resourceAccess.setAccess(tx, f.client.principal, org.id, 'machine', f.machine.id, {
            mode: 'all',
        });
        await tx.execute('INSERT INTO account_emails VALUES ($1,$2,$3)', [bob.user.id, 'bob@example.org', Date.now()]);
        return { org, space };
    });
    await confirmFixtureClient(f, bob.credential.token);

    const path = realpathSync(makeRepo(tempDir('shared-repo'), 'app'));
    const bare = server.host('acme/app', path);
    git(path, 'remote', 'add', 'origin', bare);
    git(path, 'fetch', '-q', 'origin');
    git(path, 'branch', '-q', '--set-upstream-to=origin/main');
    if (mode === 'app') {
        git(path, 'remote', 'set-url', 'origin', 'https://github.com/acme/app.git');
        f.h.daemon.services.githubModes.write('acme', 'app', 'app');
    }
    const { project } = f.h.ok('project.add', { name: 'Shared', folders: [path] });
    const other = realpathSync(makeRepo(tempDir('other-repo'), 'other'));
    git(other, 'remote', 'add', 'origin', server.host('acme/other', other));
    const { project: secret } = f.h.ok('project.add', { name: 'Owner only', folders: [other] });
    const linked = await f.h.fetch(
        `/v1/backend-worker/links/${project.id}`,
        json({ backendId: f.backendId, spaceId: setup.space.id }, 'PUT')
    );
    if (!linked.ok) throw new Error(`The Space was not linked: ${await linked.text()}`);

    const memberOf = (userId: string) => memberActor(f.backendId, userId, new Set([project.id as string]));
    /** A chat of `actor` in a worktree of its own on `branch`, with one commit that origin does not have. */
    const worktree = async (actor: ActorContext, branch: string) => {
        const root = join(f.h.config.workspacesDir, branch);
        mkdirSync(f.h.config.workspacesDir, { recursive: true });
        git(path, 'worktree', 'add', '-q', '-b', branch, root);
        const at = realpathSync(root);
        const created = (await executeCommandAsync(
            f.h.daemon.services,
            command('chat.create', {
                projectId: project.id,
                title: branch,
                workspace: { mode: 'existing', path: at },
            }),
            actor
        )) as { ok: true; data: { chat: { id: string; workspace: { id: string } } } };
        if (!created.ok) throw new Error(`No chat: ${JSON.stringify(created)}`);
        writeFileSync(join(at, `${branch}.txt`), `${branch}\n`);
        git(at, 'add', '.');
        git(at, 'commit', '-q', '-m', `Add ${branch}`);
        return { path: at, branch, chatId: created.data.chat.id, workspaceId: created.data.chat.workspace.id };
    };
    const asker =
        (token: string) =>
        async (target: string, init: RequestInit = {}) => {
            const response = await f.remote(token, target, init.method ?? 'GET', init);
            const text = await response.text();
            const isStream = response.headers.get('content-type')?.startsWith('text/event-stream');
            return {
                status: response.status,
                body: (isStream
                    ? { events: text.split('\n\n').flatMap(each => (each ? [JSON.parse(each.slice(6))] : [])) }
                    : JSON.parse(text)) as any,
            };
        };

    return {
        f,
        h: f.h,
        github,
        server,
        personal,
        bob,
        carol,
        ...setup,
        path,
        bare,
        projectOf: () => getProject(f.h.store.db, project.id as string)!,
        P: `projects/${project.id}`,
        projectId: project.id as string,
        folderId: project.folders[0].id as string,
        secret: { P: `projects/${secret.id}`, folderId: secret.folders[0].id as string, path: other },
        actors: { owner: LOCAL_OWNER_ACTOR, member: memberOf(bob.user.id), stranger: memberOf(carol.user.id) },
        worktree,
        ask: { owner: asker(f.client.token), member: asker(bob.credential.token) },
        /** The commit a branch has on the server. */
        remoteTip: (branch: string) => {
            const run = Bun.spawnSync(['git', 'rev-parse', '--verify', '-q', `refs/heads/${branch}`], {
                cwd: bare,
                env: process.env,
            });
            return run.stdout.toString().trim() || undefined;
        },
    };
}

export type SharedDevice = Awaited<ReturnType<typeof sharedDevice>>;
