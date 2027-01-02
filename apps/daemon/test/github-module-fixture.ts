import { createHash, createHmac } from 'node:crypto';
import { gitHubIntegration } from '@clowdy/integrations';

import { TEST_APP } from '../../../packages/integrations/src/github/payloads';
import { BackendAuth } from '../src/backend/auth';
import { buildAuthCookieNames } from '../src/backend/auth/schemas';
import { BackendSecretBox } from '../src/backend/secretBox';
import { automationStore, type Dialect } from './automation-store-fixture';

import type { GitHubApp, GitHubInstallation } from '@clowdy/integrations';
import type { AutomationDetail, AutomationDocument, AutomationEventTrigger } from '@clowdy/protocol';

export const SECRET = TEST_APP.webhookSecret;

interface Person {
    id: number;
    login: string;
    /** The organizations they are in, and what they are there. */
    organizations?: Record<string, { role: 'admin' | 'member'; state?: 'active' | 'pending' }>;
    /** The installations with a repository they may read. */
    sees?: number[];
}

/** GitHub as far as the module asks it: people, organizations, installations of Apps, who may push and comments. */
export class GitHubServiceFake {
    readonly accounts: Record<string, { id: number; type: 'User' | 'Organization' }> = {
        acme: { id: 900, type: 'Organization' },
        ann: { id: 501, type: 'User' },
        globex: { id: 901, type: 'Organization' },
    };
    readonly installations = new Map<number, { account: string; appId?: number; isSuspended?: boolean }>([
        [11, { account: 'acme' }],
    ]);
    permissions: Record<string, string> = {
        metadata: 'read',
        contents: 'write',
        pull_requests: 'write',
        issues: 'read',
    };
    readonly people: Person[] = [
        { id: 501, login: 'ann', organizations: { acme: { role: 'admin' } }, sees: [11] },
        { id: 502, login: 'tom', organizations: { acme: { role: 'member' } }, sees: [11] },
        { id: 666, login: 'eve' },
    ];
    /** What each may do in acme/app. Everybody else reads. */
    readonly rights: Record<string, string> = { ann: 'admin', tom: 'write' };
    /** What GitHub answers about rights in place of the truth. */
    rightsStatus = 200;
    readonly comments: { number: number; body: string }[] = [];
    /** Pull requests of acme/app, by number. */
    readonly pulls = new Map<number, { openedAt: number; commit?: string }>();
    readonly calls: string[] = [];
    /** How long GitHub takes to say what somebody is in an organization. */
    membershipMs = 0;
    /** Codes of the sign-in, with the person and what the code was made for. */
    readonly codes = new Map<string, { person: Person; challenge: string; returnTo: string }>();
    private readonly userTokens = new Map<string, Person>();
    private readonly tokens = new Set<string>();
    private made = 0;

    /** The tokens that still work, of people and of the App. */
    alive = () => [...this.userTokens.keys(), ...this.tokens];

    readonly app: GitHubApp = {
        ...TEST_APP,
        installation: async (id): Promise<GitHubInstallation | undefined> => {
            const found = this.installations.get(id);
            return (
                found && {
                    account: found.account,
                    isSuspended: Boolean(found.isSuspended),
                    permissions: this.permissions,
                }
            );
        },
        withToken: async ({ permissions }, use) => {
            for (const [name, level] of Object.entries(permissions))
                if (this.permissions[name] !== 'write' && this.permissions[name] !== level)
                    throw new Error('permission');
            const token = `ghs_${++this.made}`;
            this.tokens.add(token);
            try {
                return await use(token);
            } finally {
                this.tokens.delete(token);
            }
        },
    };

    /** A person agrees on GitHub's own page. Answers the address the browser is sent to. */
    agree(address: string, login: string): URL {
        const asked = new URL(address);
        if (asked.origin !== 'https://github.com' || asked.searchParams.get('client_id') !== TEST_APP.clientId)
            throw new Error('Not the page of the App');
        const code = `code-${++this.made}`;
        const returnTo = asked.searchParams.get('redirect_uri')!;
        this.codes.set(code, {
            person: this.people.find(person => person.login === login)!,
            challenge: asked.searchParams.get('code_challenge')!,
            returnTo,
        });
        const back = new URL(returnTo);
        back.searchParams.set('code', code);
        back.searchParams.set('state', asked.searchParams.get('state')!);
        return back;
    }

    readonly fetch = (async (input: string | URL, init: RequestInit = {}) => {
        const url = new URL(String(input));
        const method = init.method ?? 'GET';
        const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
        this.calls.push(`${method} ${url.pathname}`);
        // As `fetch` does with a signal that has ended already.
        init.signal?.throwIfAborted();
        const no = (status: number) => Response.json({ message: 'No' }, { status });
        const [kind, given] = (new Headers(init.headers).get('authorization') ?? '').split(' ');

        if (url.href === 'https://github.com/login/oauth/access_token') {
            const code = this.codes.get(body.code);
            this.codes.delete(body.code);
            const isRight =
                code &&
                body.client_secret === TEST_APP.clientSecret &&
                code.returnTo === body.redirect_uri &&
                code.challenge === createHash('sha256').update(body.code_verifier).digest('base64url');
            if (!isRight) return Response.json({ error: 'bad_verification_code' });
            const token = `ghu_${++this.made}`;
            this.userTokens.set(token, code.person);
            return Response.json({ access_token: token, token_type: 'bearer', scope: '' });
        }
        if (url.origin !== 'https://api.github.com') throw new Error(`Request outside GitHub: ${url.origin}`);
        if (method === 'DELETE' && url.pathname === `/applications/${TEST_APP.clientId}/token`) {
            const isApp = given === Buffer.from(`${TEST_APP.clientId}:${TEST_APP.clientSecret}`).toString('base64');
            if (kind !== 'Basic' || !isApp) return no(401);
            this.userTokens.delete(body.access_token);
            return new Response(null, { status: 204 });
        }

        const person = this.userTokens.get(given ?? '');
        if (person) {
            if (url.pathname === '/user') return Response.json({ id: person.id, login: person.login });
            if (url.pathname === '/user/installations') {
                const all = (person.sees ?? []).map(id => {
                    const { account, appId = TEST_APP.id, isSuspended } = this.installations.get(id)!;
                    const { id: accountId, type } = this.accounts[account]!;
                    return {
                        id,
                        app_id: appId,
                        target_type: type,
                        suspended_at: isSuspended ? '2027-01-01T00:00:00Z' : null,
                        account: { id: accountId, login: account },
                    };
                });
                const size = Number(url.searchParams.get('per_page'));
                const from = (Number(url.searchParams.get('page')) - 1) * size;
                return Response.json({ total_count: all.length, installations: all.slice(from, from + size) });
            }
            if (this.membershipMs > 0)
                await new Promise((resolve, reject) => {
                    setTimeout(resolve, this.membershipMs);
                    init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
                });
            const organization = /^\/user\/memberships\/orgs\/([^/]+)$/.exec(url.pathname)?.[1];
            const membership = organization && person.organizations?.[organization];
            if (!membership) return no(404);
            const { role, state = 'active' } = membership;
            return Response.json({
                role,
                state,
                organization: { id: this.accounts[organization!]!.id, login: organization },
            });
        }
        if (!this.tokens.has(given ?? '')) return no(401);
        const login = /^\/users\/([^/]+)$/.exec(url.pathname)?.[1];
        if (login) {
            const found = this.people.find(each => each.login === decodeURIComponent(login).toLowerCase());
            return found ? Response.json({ id: found.id, login: found.login }) : no(404);
        }
        const asked = /^\/repos\/acme\/app\/collaborators\/([^/]+)\/permission$/.exec(url.pathname)?.[1];
        if (asked) {
            if (this.rightsStatus !== 200) return no(this.rightsStatus);
            const found = this.people.find(each => each.login === asked);
            if (!found) return no(404);
            return Response.json({
                permission: this.rights[asked] ?? 'read',
                role_name: this.rights[asked] ?? 'read',
                user: { id: found.id, login: found.login },
            });
        }
        const pull = this.pulls.get(Number(/^\/repos\/acme\/app\/pulls\/(\d+)$/.exec(url.pathname)?.[1]));
        if (pull)
            return Response.json({
                state: 'open',
                created_at: new Date(pull.openedAt).toISOString(),
                head: { ref: 'fix', sha: pull.commit ?? 'a'.repeat(40), repo: { id: 22 } },
                base: { ref: 'main', repo: { id: 22, default_branch: 'main' } },
            });
        const number = /^\/repos\/acme\/app\/issues\/(\d+)\/comments$/.exec(url.pathname)?.[1];
        if (number && method === 'POST') {
            this.comments.push({ number: Number(number), body: body.body });
            return Response.json(
                { html_url: `https://github.com/acme/app/pull/${number}#issuecomment-1` },
                { status: 201 }
            );
        }
        return no(404);
    }) as typeof fetch;
}

/** Cloud with the GitHub module. An installation is connected in the database alone: how a person connects one has its own test. */
export async function withGitHub(dialect: Dialect, { callMs }: { callMs?: number } = {}) {
    const github = new GitHubServiceFake();
    const c = await automationStore(
        dialect,
        undefined,
        { modules: [gitHubIntegration(github.app)], fetch: github.fetch, ...(callMs && { callMs }) },
        { web: { respond: () => undefined } }
    );
    /** A browser where the person is signed in to Cloud. */
    const browser = async (userId: string) => {
        const origin = `http://127.0.0.1:${c.server.port}`;
        const session = await c.store.db.write(tx => new BackendAuth(c.store).openSession(tx, userId, origin));
        const { sessionName } = buildAuthCookieNames(c.store.backendId, origin, false);
        return async <T = any>(path: string, body?: object, headers: Record<string, string> = {}) => {
            const response = await fetch(`${origin}/auth/connect${path}`, {
                method: body ? 'POST' : 'GET',
                headers: {
                    origin,
                    cookie: `${sessionName}=${session.token}`,
                    'x-clowdy-proof': session.proof,
                    'x-clowdy-csrf': session.csrf,
                    ...(body && { 'content-type': 'application/json' }),
                    ...headers,
                },
                ...(body && { body: JSON.stringify(body) }),
            });
            return { status: response.status, body: (await response.json()) as T };
        };
    };
    /** As an administrator in the app. */
    const api = async <T = any>(token: string, method: string, path = '', teamId = c.org.id) => {
        const response = await fetch(
            `http://127.0.0.1:${c.server.port}/v1/organizations/${teamId}/integrations${path}`,
            {
                method,
                headers: {
                    authorization: `Bearer ${token}`,
                    'x-clowdy-backend-protocol': '1',
                    'content-type': 'application/json',
                },
                ...(method === 'POST' && { body: '{}' }),
            }
        );
        return { status: response.status, body: (await response.json()) as T };
    };
    let count = 0;
    const deliver = async (
        { event, payload }: { event: string; payload: object },
        { secret = SECRET, delivery = `d-${++count}`, headers = {} as Record<string, string | undefined> } = {}
    ) => {
        const body = JSON.stringify(payload);
        const response = await fetch(`http://127.0.0.1:${c.server.port}/v1/integrations/github/events`, {
            method: 'POST',
            headers: Object.fromEntries(
                Object.entries({
                    'content-type': 'application/json',
                    'x-github-event': event,
                    'x-github-delivery': delivery,
                    'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
                    ...headers,
                }).filter((entry): entry is [string, string] => entry[1] !== undefined)
            ),
            body,
        });
        return { status: response.status, text: await response.text() };
    };
    /** Writes a connection down as connecting does. */
    const bind = async (installation = 11, teamId = c.org.id, name = 'acme') => {
        const id = `int_${crypto.randomUUID()}`;
        const values = new BackendSecretBox(c.store.directory).sealJson(
            { installation: String(installation), account: name },
            { teamId, serverId: id, field: 'connection' }
        );
        await c.store.db.write(tx =>
            tx.execute(
                `INSERT INTO integration_connections (id, "teamId", service, name, "nameKey", account, address, "values", "createdAt", "accountKey")
                 VALUES ($1,$2,'github',$3,$6,$3,'',$4,1,$5)`,
                [id, teamId, name, values, String(installation), name.toLowerCase()]
            )
        );
        return id;
    };
    const folder = c.ok(
        await c.alice<{ id: string }>('POST', 'folders', { name: 'app', gitUrl: 'https://github.com/acme/app.git' })
    );
    const automate = async (
        trigger: Partial<AutomationEventTrigger> = {},
        more: Partial<AutomationDocument> = {}
    ): Promise<AutomationDetail> => {
        const made = await c.create({
            name: 'Review',
            triggers: [{ type: 'event', connection: 'acme', on: 'opened', ...trigger }],
            where: { device: 'Laptop', folder: 'app' },
            ...more,
        });
        return c.enable(made.id);
    };
    /** A genuine event, and all the work after it. */
    const send = async (event: Parameters<typeof deliver>[0]) => {
        const answer = await deliver(event);
        if (answer.status !== 200) throw new Error(`${answer.status} ${answer.text}`);
        await c.settle();
    };
    const started = async () => (await c.runs('?limit=100')).toReversed();
    return { ...c, c, github, browser, api, deliver, bind, folder, automate, send, started };
}
