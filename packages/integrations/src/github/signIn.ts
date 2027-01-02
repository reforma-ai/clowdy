import { IntegrationError, type IntegrationSignIn } from '../module';
import { apiHeaders, GITHUB_API, type GitHubApp } from './app';

const AUTHORIZE = 'https://github.com/login/oauth/authorize';
const TOKEN = 'https://github.com/login/oauth/access_token';
const PER_PAGE = 100;
/** Nobody has more, and an answer that never ends must not hold Cloud. */
const MAX_PAGES = 5;
/** Organizations asked about at the same time, since somebody can be in very many. */
const AT_ONCE = 10;
const REVOKE_MS = 5_000;

interface Account {
    id: number;
    login: string;
}

interface Installation {
    id: number;
    app_id: number;
    target_type: string;
    suspended_at: string | null;
    account: Account | null;
}

/**
 * Proves with a sign-in of the person which installations of the App are theirs. That GitHub lists an installation for them only says that they can read a repository in it, so
 * they have to be the account itself, or an owner of the organization.
 */
export const gitHubSignIn = (app: Pick<GitHubApp, 'id' | 'slug' | 'clientId' | 'clientSecret'>): IntegrationSignIn => ({
    addAddress: `https://github.com/apps/${app.slug}/installations/new`,

    address({ state, challenge, returnTo }) {
        const url = new URL(AUTHORIZE);
        url.search = new URLSearchParams({
            client_id: app.clientId,
            redirect_uri: returnTo,
            state,
            code_challenge: challenge,
            code_challenge_method: 'S256',
            prompt: 'select_account',
        }).toString();
        return url.href;
    },

    async accounts({ code, verifier, returnTo }, { fetch, signal }) {
        const client = { client_id: app.clientId, client_secret: app.clientSecret };
        const given = await fetch(TOKEN, {
            method: 'POST',
            redirect: 'manual',
            signal,
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            body: JSON.stringify({ ...client, code, code_verifier: verifier, redirect_uri: returnTo }),
        });
        const { access_token: token } = (given.ok ? await given.json() : {}) as { access_token?: unknown };
        if (typeof token !== 'string' || !token) throw new IntegrationError('GitHub did not confirm the sign-in');

        const get = async (path: string) => {
            const response = await fetch(`${GITHUB_API}${path}`, {
                redirect: 'manual',
                signal,
                headers: apiHeaders(`Bearer ${token}`),
            });
            return { status: response.status, body: response.ok ? ((await response.json()) as unknown) : undefined };
        };
        try {
            const me = (await get('/user')).body as { id?: unknown } | undefined;
            if (!Number.isSafeInteger(me?.id)) throw new Error('no user');
            const found: Installation[] = [];
            for (let page = 1; page <= MAX_PAGES; page++) {
                const { body } = await get(`/user/installations?per_page=${PER_PAGE}&page=${page}`);
                const { installations } = body as { installations: Installation[] };
                found.push(...installations);
                if (installations.length < PER_PAGE) break;
            }
            const isTheirs = async ({ target_type, account }: Installation & { account: Account }) => {
                if (target_type !== 'Organization') return target_type === 'User' && account.id === me!.id;
                const { status, body } = await get(`/user/memberships/orgs/${encodeURIComponent(account.login)}`);
                if (status >= 500 || status === 429) throw new Error(`membership ${status}`);
                const { role, state, organization } = (body ?? {}) as {
                    role?: unknown;
                    state?: unknown;
                    organization?: { id?: unknown };
                };
                return role === 'admin' && state === 'active' && organization?.id === account.id;
            };
            const usable = found.filter(
                (each): each is Installation & { account: Account } =>
                    each.app_id === app.id &&
                    !each.suspended_at &&
                    each.account !== null &&
                    Number.isSafeInteger(each.id)
            );
            const accounts = [];
            for (let at = 0; at < usable.length; at += AT_ONCE) {
                const some = usable.slice(at, at + AT_ONCE);
                const answers = await Promise.all(some.map(isTheirs));
                accounts.push(...some.filter((_, index) => answers[index]));
            }
            return accounts.map(({ id, account: { login } }) => ({
                key: String(id),
                name: login,
                values: { installation: String(id), account: login },
            }));
        } finally {
            // It would end by itself within hours. What was found holds without it.
            await fetch(`${GITHUB_API}/applications/${encodeURIComponent(app.clientId)}/token`, {
                method: 'DELETE',
                redirect: 'manual',
                // Of its own, since the other one ends when GitHub was slow, and that is when the token has to go too.
                signal: AbortSignal.timeout(REVOKE_MS),
                headers: {
                    ...apiHeaders(`Basic ${Buffer.from(`${app.clientId}:${app.clientSecret}`).toString('base64')}`),
                    'content-type': 'application/json',
                },
                body: JSON.stringify({ access_token: token }),
            }).catch(() => undefined);
        }
    },
});
