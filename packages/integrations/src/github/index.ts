import { type IntegrationContext, IntegrationError, type IntegrationModule, type IntegrationSubject } from '../module';
import { apiHeaders, GITHUB_API, type GitHubApp } from './app';
import { gitHubShared, readGitHubEvent } from './events';
import { gitHubSignIn } from './signIn';
import { quiet } from './text';

export type { GitHubApp, GitHubInstallation, GitHubTokenPermissions } from './app';

const words = (en: string, es: string, ru: string) => ({ en, es, ru });

/** What the App has to have, beside what the Git of automations needs. */
const NEEDED = { pull_requests: ['write'], issues: ['read', 'write'] } as const;

/** GitHub for automations, through the one App of this Cloud. */
export function gitHubIntegration(app: GitHubApp): IntegrationModule {
    const ask = (
        { fetch, signal }: IntegrationContext,
        token: string,
        path: string,
        init: { method?: string; body?: unknown } = {}
    ) =>
        fetch(`${GITHUB_API}${path}`, {
            method: init.method ?? 'GET',
            // Never followed, since the token is not for another address.
            redirect: 'manual',
            signal,
            headers: {
                ...apiHeaders(`Bearer ${token}`),
                ...(init.body !== undefined && { 'content-type': 'application/json' }),
            },
            ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
        });
    const repositoryOf = ({ place = {} }: IntegrationSubject) => ({
        path: `/repos/${encodeURIComponent(place.owner!)}/${encodeURIComponent(place.name!)}`,
        repositoryId: Number(place.repositoryId),
        number: Number(place.number),
    });

    return {
        description: {
            id: 'github',
            name: 'GitHub',
            signIn: true,
            fields: [],
            triggers: [
                {
                    id: 'opened',
                    label: words('Pull request opened', 'Pull request abierto', 'Открыт pull request'),
                    once: true,
                    repository: true,
                    conditions: [
                        { id: 'base', label: words('Base branch', 'Rama base', 'Базовая ветка'), values: 'text' },
                        { id: 'labels', label: words('Labels', 'Etiquetas', 'Метки'), values: 'text' },
                    ],
                },
                {
                    id: 'tagged',
                    label: words('Agent tagged', 'Agente mencionado', 'Агент упомянут'),
                    repository: true,
                    write: `@${app.slug}`,
                    conditions: [],
                },
            ],
        },

        signIn: gitHubSignIn(app),
        shared: gitHubShared(app),

        async check({ values }) {
            const found = await app.installation(Number(values.installation));
            if (!found) return { ok: false, message: 'The Clowdy GitHub App is no longer installed there' };
            if (found.isSuspended) return { ok: false, message: 'The Clowdy GitHub App is suspended there' };
            const isLacking = Object.entries(NEEDED).some(
                ([name, levels]) => !(levels as readonly unknown[]).includes(found.permissions[name])
            );
            return isLacking
                ? {
                      ok: false,
                      message: 'The Clowdy GitHub App lacks a permission. Accept its new permissions on GitHub',
                  }
                : { ok: true };
        },

        read: request => readGitHubEvent(request, app),

        hasRepository(address, { values }) {
            const url = URL.canParse(address) ? new URL(address) : undefined;
            return (
                url?.hostname === 'github.com' &&
                url.pathname.split('/')[1]?.toLowerCase() === values.account!.toLowerCase()
            );
        },

        /** GitHub finds people by their whole login only. */
        async find(what, text, { values }, context) {
            const login = text.trim().replace(/^@/, '');
            if (what !== 'people' || !/^[a-z\d](?:[a-z\d-]{0,38})(?:\[bot\])?$/i.test(login)) return [];
            return app.withToken(
                { installationId: Number(values.installation), permissions: { metadata: 'read' } },
                async token => {
                    const response = await ask(context, token, `/users/${encodeURIComponent(login)}`);
                    if (response.status === 404) return [];
                    if (!response.ok) throw new Error(`users ${response.status}`);
                    const user = (await response.json()) as { id: number; login: string };
                    return [{ id: String(user.id), name: user.login }];
                }
            );
        },

        async isOnTeam({ id, name }, subject, { values }, context) {
            // A bot is nobody who may push in the name of the team.
            if (name.endsWith('[bot]')) return false;
            const { path, repositoryId } = repositoryOf(subject);
            return app.withToken(
                { installationId: Number(values.installation), repositoryId, permissions: { metadata: 'read' } },
                async token => {
                    const response = await ask(
                        context,
                        token,
                        `${path}/collaborators/${encodeURIComponent(name)}/permission`
                    );
                    if (!response.ok) throw new Error(`permission ${response.status}`);
                    const { permission, user } = (await response.json()) as {
                        permission?: unknown;
                        user?: { id?: unknown } | null;
                    };
                    // Somebody else can have taken the login since.
                    if (String(user?.id) !== id) throw new Error('permission of somebody else');
                    if (permission === 'admin' || permission === 'write') return true;
                    if (permission === 'read' || permission === 'none') return false;
                    throw new Error('unknown permission');
                }
            );
        },

        async reply(text, subject, { values }, context) {
            const { path, repositoryId, number } = repositoryOf(subject);
            return app.withToken(
                { installationId: Number(values.installation), repositoryId, permissions: { pull_requests: 'write' } },
                async token => {
                    const response = await ask(context, token, `${path}/issues/${number}/comments`, {
                        method: 'POST',
                        body: { body: quiet(text) },
                    });
                    if (response.status === 403)
                        throw new IntegrationError(
                            'GitHub did not let Clowdy comment there. The conversation may be locked'
                        );
                    if (response.status === 404 || response.status === 410)
                        throw new IntegrationError('The pull request is not there any more');
                    if (!response.ok) throw new IntegrationError('GitHub did not take the comment');
                    const { html_url: url } = (await response.json()) as { html_url?: string };
                    return { ...(url && { url }) };
                }
            );
        },
    };
}
