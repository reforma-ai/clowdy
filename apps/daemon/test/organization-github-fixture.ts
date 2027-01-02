import { generateKeyPairSync } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { gitHubIntegration } from '@clowdy/integrations';

import { TEST_APP } from '../../../packages/integrations/src/github/payloads';
import { getRunOwner } from '../src/actor';
import { PostgresBackendDatabase } from '../src/backend/database';
import { BackendGitHub } from '../src/backend/github';
import { GitHubInstallationIssuer } from '../src/backend/githubIssuer';
import { BackendStore } from '../src/backend/store';
import { ToolBridge } from '../src/engine/acp/bridge';
import { toolsFor } from '../src/runs/tools';
import { QUICK_RUNS } from './automation-cloud-fixture';
import { automationDevice, repository } from './automation-devices-fixture';
import { scratch } from './automation-store-fixture';
import { cleanup } from './backend-workspace-fixture';
import { startGitHubGit } from './gitHubGitServer';
import { git, tempDir, toolDeps, waitFor } from './helpers';

import type { BackendGitHubOperation } from '@clowdy/protocol';
import type { TeamGitHubIssuer } from '../src/backend/github';
import type { Dialect } from './automation-store-fixture';
import type { Script } from './helpers';

/** What every token of the connection begins with. */
export const SECRET = 'ghs_organization_secret_';

const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });

/** A certificate for 127.0.0.1 that only who is told of it trusts. */
function certificate() {
    const dir = tempDir('certificate');
    const [cert, key] = [join(dir, 'cert.pem'), join(dir, 'key.pem')];
    const args = ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=127.0.0.1'];
    const made = Bun.spawnSync([
        'openssl',
        ...args,
        '-addext',
        'subjectAltName=IP:127.0.0.1',
        '-keyout',
        key,
        '-out',
        cert,
    ]);
    if (made.exitCode !== 0) throw new Error('No certificate was made');
    return { file: cert, cert: readFileSync(cert, 'utf8'), key: readFileSync(key, 'utf8') };
}

interface Token {
    repository: string;
    permissions: Record<string, string>;
    isOver: boolean;
}
interface Pull {
    number: number;
    title: string;
    body: string;
    head: string;
    base: string;
    merged?: boolean;
    /** From a repository of somebody else: only `refs/pull` has its code. */
    isForeign?: boolean;
    comments: string[];
    openedAt?: string;
}

/**
 * GitHub with one App: its installations API, its pull requests and its Git over HTTPS. A token works only for its repository, with its permissions, until it is given back.
 */
export class OrganizationGitHubFake {
    readonly certificate = certificate();
    readonly installation = {
        id: 11,
        app_id: 7,
        app_slug: 'clowdy-test',
        suspended_at: null as string | null,
        permissions: { metadata: 'read', contents: 'write', pull_requests: 'write' } as Record<string, string>,
    };
    isInstalled = true;
    readonly covered = new Map([
        ['acme/app', 22],
        ['acme/other', 33],
    ]);
    /** The names repositories have now, by the one they had: GitHub sends whoever asks for the old one on. */
    readonly renamed = new Map<string, string>();
    /** GitHub does not take a token back. */
    keepsTokens = false;
    /** The longest line of questions about repositories that were asked at once. */
    atOnce = 0;
    private asking = 0;
    readonly tokens = new Map<string, Token>();
    readonly pulls: Pull[] = [];
    readonly calls: string[] = [];
    /** Looks at each request of Git before it is answered. */
    onGit?: (request: { repository: string; write: boolean; path: string }, token: Token) => unknown;
    readonly git = startGitHubGit({
        tls: this.certificate,
        lets: async (given, request) => {
            const token = this.tokens.get(given ?? '');
            if (!token) return false;
            await this.onGit?.(request, token);
            const needed = request.write ? ['write'] : ['read', 'write'];
            return (
                !token.isOver &&
                token.repository === request.repository.toLowerCase() &&
                needed.includes(token.permissions.contents ?? '')
            );
        },
    });
    private made = 0;

    /** The tokens that still work. */
    alive = () => [...this.tokens.values()].filter(({ isOver }) => !isOver);

    private tip(repository: string, branch: string): string | undefined {
        const bare = join(this.root!, `${repository}.git`);
        const run = Bun.spawnSync(['git', 'rev-parse', '--verify', '-q', `refs/heads/${branch}`], { cwd: bare });
        return run.stdout.toString().trim() || undefined;
    }
    /** The newest commit of a pull request. GitHub keeps it under `refs/pull` too. */
    private headOf(repository: string, pull: Pull): string | undefined {
        const ref = `refs/pull/${pull.number}/head`;
        const bare = join(this.root!, `${repository}.git`);
        if (pull.isForeign) return git(bare, 'rev-parse', ref);
        const sha = this.tip(repository, pull.head);
        if (sha) git(bare, 'update-ref', ref, sha);
        return sha;
    }
    /** Who may do what in the repositories. */
    readonly people: Record<string, { id: number; permission: string }> = {
        ann: { id: 501, permission: 'admin' },
        eve: { id: 666, permission: 'read' },
    };
    root?: string;

    readonly fetch = (async (input: string | URL, init: RequestInit = {}) => {
        const url = new URL(String(input));
        // The names of owners and repositories have no case, those of branches do.
        const path = url.pathname.replace(/^\/repos\/[^/]+\/[^/]+/, name => name.toLowerCase());
        const method = init.method ?? 'GET';
        const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
        const bearer = new Headers(init.headers).get('authorization')?.slice(7) ?? '';
        this.calls.push(`${method} ${path}`);
        if (url.origin !== 'https://api.github.com') throw new Error(`Request outside the API: ${url.origin}`);
        const no = (status: number, message = 'No') => Response.json({ message }, { status });

        const asked = /^\/repos\/([^/]+\/[^/]+)/.exec(path)?.[1];
        if (asked && this.renamed.has(asked))
            return new Response(null, {
                status: 301,
                headers: { location: `https://api.github.com/repositories/${this.covered.get(asked)}` },
            });
        if (path === '/app/installations/11') return this.isInstalled ? Response.json(this.installation) : no(404);
        if (path === '/app/installations/11/access_tokens') {
            if (!this.isInstalled) return no(404);
            const name = body.repositories
                ? [...this.covered.keys()].find(each => each.split('/')[1] === body.repositories[0])
                : [...this.covered].find(([, id]) => id === body.repository_ids[0])?.[0];
            if (!name) return no(422, 'There is at least one repository that does not exist or is not accessible');
            const wanted = Object.entries(body.permissions as Record<string, string>);
            const has = this.installation.permissions;
            if (wanted.some(([key, level]) => has[key] !== 'write' && has[key] !== level))
                return no(422, 'The permissions requested are not granted to this installation.');
            const token = `${SECRET}${++this.made}`;
            this.tokens.set(token, { repository: name, permissions: body.permissions, isOver: false });
            return Response.json({
                token,
                expires_at: new Date(Date.now() + 3_600_000).toISOString(),
                repositories: [{ id: this.covered.get(name), full_name: this.renamed.get(name) ?? name }],
                permissions: { ...body.permissions, metadata: 'read' },
            });
        }
        const ofInstallation = /^\/repos\/([^/]+\/[^/]+)\/installation$/.exec(path)?.[1];
        if (ofInstallation) {
            this.atOnce = Math.max(this.atOnce, ++this.asking);
            await Bun.sleep(20);
            this.asking--;
            return this.isInstalled && this.covered.has(ofInstallation) ? Response.json(this.installation) : no(404);
        }

        const token = this.tokens.get(bearer);
        if (!token || token.isOver) return no(401);
        if (path === '/installation/token') {
            if (this.keepsTokens) return no(500);
            token.isOver = true;
            return new Response(null, { status: 204 });
        }
        const [, repository, rest] = /^\/repos\/([^/]+\/[^/]+)(.*)$/.exec(path) ?? [];
        if (repository !== token.repository) return no(404);
        const may = (key: string, level: 'read' | 'write') =>
            token.permissions[key] === 'write' || token.permissions[key] === level;
        if (rest === '')
            return Response.json({ id: this.covered.get(repository!), full_name: repository, default_branch: 'main' });
        const ref = /^\/git\/ref\/heads\/(.+)$/.exec(rest!)?.[1];
        if (ref) {
            const sha = may('contents', 'read') && this.tip(repository!, decodeURIComponent(ref));
            return sha ? Response.json({ ref: `refs/heads/${ref}`, object: { sha } }) : no(404);
        }
        const person = /^\/collaborators\/([^/]+)\/permission$/.exec(rest!)?.[1];
        if (person) {
            const found = this.people[person];
            return found
                ? Response.json({ permission: found.permission, user: { id: found.id, login: person } })
                : no(404);
        }
        const shown = (pull: Pull) => ({
            number: pull.number,
            title: pull.title,
            html_url: `https://github.com/${repository}/pull/${pull.number}`,
            state: pull.merged ? 'closed' : 'open',
            merged: pull.merged === true,
            created_at: pull.openedAt ?? new Date().toISOString(),
            head: {
                ref: pull.head,
                sha: this.headOf(repository!, pull),
                repo: pull.isForeign ? { id: 999 } : { id: this.covered.get(repository!) },
            },
            base: { ref: pull.base, repo: { id: this.covered.get(repository!), default_branch: 'main' } },
        });
        if (rest === '/pulls' && method === 'GET') {
            if (!may('pull_requests', 'read')) return no(403);
            const head = url.searchParams.get('head')?.split(':')[1];
            return Response.json(this.pulls.filter(pull => !pull.merged && (!head || pull.head === head)).map(shown));
        }
        if (rest === '/pulls' && method === 'POST') {
            if (!may('pull_requests', 'write')) return no(403);
            if (!may('contents', 'read')) return no(422, 'not all refs are readable');
            const pull = {
                ...body,
                number: this.pulls.length + 1,
                comments: [],
                openedAt: new Date().toISOString(),
            } as Pull;
            this.pulls.push(pull);
            return Response.json(shown(pull), { status: 201 });
        }
        const [, kind, number, action] = /^\/(pulls|issues)\/(\d+)(?:\/(merge|comments))?$/.exec(rest!) ?? [];
        const pull = this.pulls[Number(number) - 1];
        if (!pull) return no(404);
        if (kind === 'issues' && action === 'comments' && method === 'POST') {
            if (!may('pull_requests', 'write')) return no(403);
            pull.comments.push(body.body);
            return Response.json({ html_url: `${shown(pull).html_url}#issuecomment-1` }, { status: 201 });
        }
        if (action === 'merge' && method === 'PUT') {
            if (!may('contents', 'write')) return no(403);
            pull.merged = true;
            return Response.json({ merged: true, sha: body.sha });
        }
        return action ? no(404) : Response.json(shown(pull));
    }) as typeof fetch;
}

/** A port that nothing listens on: git of the device that turns to GitHub.com says that it did not reach this. */
export const NOWHERE = 'http://127.0.0.1:9';

export const EVERYTHING: BackendGitHubOperation[] = [
    'clone',
    'fetch',
    'push',
    'create_pull_request',
    'merge_pull_request',
];

/**
 * A device whose owner is not signed in to GitHub, in an Organization whose own connection is allowed for `acme/app`. `github`: what stands behind GitHub.com. The Git of the
 * device itself has no sign-in that GitHub would take.
 */
export async function organizationDevice({
    script = async function* () {
        yield { type: 'done' };
    } as Script,
    operations = EVERYTHING,
    here = true,
    dialect = 'sqlite',
    service = false,
}: {
    script?: Script;
    operations?: BackendGitHubOperation[];
    here?: boolean;
    dialect?: Dialect;
    /** Cloud has the whole App, so the module of GitHub asks the same GitHub. */
    service?: boolean;
} = {}) {
    const github = new OrganizationGitHubFake();
    cleanup.push(() => github.git.stop());
    // The shells of agents and the daemon's own Git know the certificate as a network of a company would have it.
    const before = process.env.GIT_SSL_CAINFO;
    process.env.GIT_SSL_CAINFO = github.certificate.file;
    cleanup.push(() => {
        if (before === undefined) delete process.env.GIT_SSL_CAINFO;
        else process.env.GIT_SSL_CAINFO = before;
    });
    let issuer: GitHubInstallationIssuer | undefined;
    const backend = {
        githubFetch: github.fetch,
        githubIssuer: {
            withToken: (input, use) => issuer!.withToken(input, use),
            check: input => issuer!.check(input),
            find: input => issuer!.find(input),
        } satisfies TeamGitHubIssuer,
        ...(service && {
            integrations: {
                modules: [
                    gitHubIntegration({
                        ...TEST_APP,
                        installation: id => issuer!.installation(id),
                        withToken: (access, use) => issuer!.withConnectionToken(access, use),
                    }),
                ],
                fetch: github.fetch,
            },
        }),
    };
    const d = await automationDevice(script, 'native', {
        backend,
        gitServer: github.git,
        automations: QUICK_RUNS,
        ...(dialect === 'postgres' && {
            openStore: async (directory: string) =>
                BackendStore.open(new PostgresBackendDatabase(await scratch()), { directory }),
        }),
    });
    d.github.signedIn = false;
    issuer = new GitHubInstallationIssuer(d.f.store, '7', pem.toString(), github.fetch);
    github.root = join(d.bare, '..', '..');
    git(d.path, 'remote', 'set-url', 'origin', 'https://github.com/acme/app.git');

    const connection = new BackendGitHub(d.f.store);
    await d.f.store.db.write(tx => connection.bindInstallation(tx, d.f.admin.principal, 11, d.org.id));
    /** What the Organization allows in a repository of a Space, as an administrator sets it. */
    const allow = async (allowed: BackendGitHubOperation[], name = 'acme/app', spaceId: string = d.space.id) => {
        const grants = await d.f.store.db.read(tx => connection.get(tx, d.f.client.principal, spaceId));
        await d.f.store.db.write(tx =>
            connection.put(tx, d.f.client.principal, spaceId, {
                repository: name,
                installationId: 11,
                repositoryId: github.covered.get(name) ?? 99,
                operations: allowed,
                revision: grants.find(grant => grant.repository === name)?.revision ?? 0,
            })
        );
    };
    if (operations.length > 0) await allow(operations);
    const folderId = await repository(d, undefined, here);

    /**
     * The shell of the agent of a chat: what the daemon itself gave its process, with the device's own Git configuration beneath.
     */
    const shell = async (chatId: string, cwd?: string) => {
        const { path } = cwd
            ? { path: cwd }
            : (d.h.store.db
                  .query('SELECT w.path FROM chats c JOIN workspaces w ON w.id=c.workspace_id WHERE c.id=?')
                  .get(chatId) as { path: string });
        const turn = d.engine.turns.find(each => each.cwd === path)!;
        const { services } = d.h.daemon;
        const { id } = d.h.store.db.query('SELECT id FROM runs WHERE chat_id=? ORDER BY rowid DESC').get(chatId) as {
            id: string;
        };
        const run = services.runs.require(id);
        const bridge = new ToolBridge();
        cleanup.push(() => bridge.stop());
        const access = bridge.register(
            toolsFor(toolDeps(services), run, services.runs.modeOf(run)),
            new AbortController().signal
        );
        const dir = join(d.h.config.dataDir, 'bin');
        const env: Record<string, string | undefined> = {
            ...process.env,
            ...d.personal,
            ...turn.env,
            PATH: `${dir}${delimiter}${process.env.PATH}`,
            CLOWDY_CLI: join(dir, 'clowdy'),
            CLOWDY_CLI_URL: access.cli!.url,
            CLOWDY_CLI_AUTH: access.cli!.auth,
            GIT_TERMINAL_PROMPT: '0',
            // What the agent's own git asks of GitHub.com goes nowhere.
            https_proxy: NOWHERE,
            no_proxy: '127.0.0.1',
        };
        const sh = async (command: string) => {
            const child = Bun.spawn(['sh', '-c', command], { cwd: path, env, stdout: 'pipe', stderr: 'pipe' });
            const [stdout, stderr, code] = await Promise.all([
                new Response(child.stdout).text(),
                new Response(child.stderr).text(),
                child.exited,
            ]);
            return { stdout, stderr, code };
        };
        return { sh, path, env, owner: getRunOwner(d.h.store.db, id) };
    };
    /** What Cloud has of a run the device reported the chat with. */
    const reported = async (chatId: string, { machineId = d.machineId, spaceId = d.space.id as string } = {}) => {
        const [automationId, runId] = [crypto.randomUUID(), crypto.randomUUID()];
        await d.f.store.db.write(async tx => {
            await tx.execute(
                `INSERT INTO automations (id, "spaceId", name, "nameKey", enabled, version, "createdAt", "updatedAt", "updatedBy")
                 VALUES ($1,$2,'Work',$1,1,1,1,1,'somebody')`,
                [automationId, spaceId]
            );
            await tx.execute(
                `INSERT INTO automation_runs (id, "spaceId", "automationId", position, name, version, "machineId", state, "triggerType", "plannedAt", "stepsTotal", "deviceSeq", "sentAt", "finishedAt", "createdAt", revision)
                 VALUES ($1,$2,$3,(SELECT COUNT(*)+1 FROM automation_runs),'Work',1,$4,'succeeded','manual',1,1,1,1,2,1,1)`,
                [runId, spaceId, automationId, machineId]
            );
            await tx.execute('INSERT INTO automation_chats VALUES ($1,$2,$3)', [machineId, chatId, runId]);
        });
        return { automationId, runId };
    };
    /** A chat of the Automations account on a branch of its own, whose first turn is over, of a run that has ended. */
    const chat = async () => {
        const { chatId } = await d.start();
        const run = await reported(chatId);
        await waitFor(() => {
            const last = d.h.store.db
                .query('SELECT status FROM runs WHERE chat_id=? ORDER BY rowid DESC')
                .get(chatId) as { status: string } | null;
            return last && !['queued', 'running'].includes(last.status) ? true : undefined;
        }, 'the run to end');
        return { chatId, run, ...(await shell(chatId)) };
    };
    cleanup.push(() => rmSync(d.h.config.dataDir, { recursive: true, force: true }));

    return { ...d, organization: github, connection, allow, shell, chat, reported, cloudFolderId: folderId };
}

export type OrganizationDevice = Awaited<ReturnType<typeof organizationDevice>>;
