import { type IntegrationContext, IntegrationError, type IntegrationModule, type IntegrationSubject } from '../module';
import { apiHeaders, GITHUB_API, type GitHubApp } from './app';
import { CHECKS_FAILED, gitHubShared, readGitHubEvent } from './events';
import { gitHubSignIn } from './signIn';
import { quiet } from './text';

import type { IntegrationText } from '@clowdy/protocol';

export type { GitHubApp, GitHubInstallation, GitHubTokenPermissions } from './app';

const words = (en: string, es: string, ru: string) => ({ en, es, ru });

const no = (text: IntegrationText) => ({ ok: false as const, message: text.en, words: text });

const NOT_INSTALLED = words(
    'The Clowdy app is no longer installed there',
    'La aplicación de Clowdy ya no está instalada allí',
    'Приложение Clowdy там больше не установлено'
);
const SUSPENDED = words(
    'The Clowdy app is suspended there',
    'La aplicación de Clowdy está suspendida allí',
    'Приложение Clowdy там приостановлено'
);
const LACKING = words(
    'The Clowdy app lacks a permission. An owner has to accept its new permissions on GitHub.',
    'A la aplicación de Clowdy le falta un permiso. Un propietario tiene que aceptar los nuevos permisos en GitHub.',
    'Приложению Clowdy не хватает разрешения. Владельцу нужно принять новые разрешения на GitHub.'
);

/** What the App has to have, beside what the Git of automations needs. */
const NEEDED = { pull_requests: ['write'], issues: ['read', 'write'] } as const;

/** What is read of a pull request just before a run works on it. */
interface PullRequestCode {
    state: string;
    created_at: string;
    head: { ref: string; sha: string; repo: { id: number } | null };
    base: { ref: string; repo: { id: number; default_branch: string } };
}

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
                    hint: words(
                        'Once for each pull request, when it is ready and fits. New commits start nothing.',
                        'Una vez por pull request, cuando está listo y encaja. Los commits nuevos no inician nada.',
                        'Один раз для каждого pull request, когда он готов и подходит. Новые коммиты ничего не запускают.'
                    ),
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
                    hint: words(
                        'Write this in a comment or a review of a pull request',
                        'Escribe esto en un comentario o una revisión de un pull request',
                        'Напиши это в комментарии или ревью pull request'
                    ),
                    repository: true,
                    message: true,
                    write: `@${app.slug}`,
                    conditions: [],
                },
            ],
        },

        signIn: gitHubSignIn(app),
        shared: gitHubShared(app),

        async check({ values }) {
            const found = await app.installation(Number(values.installation));
            if (!found) return no(NOT_INSTALLED);
            if (found.isSuspended) return no(SUSPENDED);
            const isLacking = Object.entries(NEEDED).some(
                ([name, levels]) => !(levels as readonly unknown[]).includes(found.permissions[name])
            );
            return { ...(isLacking ? no(LACKING) : { ok: true as const }), account: found.account };
        },

        reports: [CHECKS_FAILED],
        read: request => readGitHubEvent(request, app),

        hasRepository(address, account) {
            const url = URL.canParse(address) ? new URL(address) : undefined;
            return (
                url?.hostname.toLowerCase() === 'github.com' &&
                url.pathname.split('/')[1]?.toLowerCase() === account.toLowerCase()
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

        async checkout(subject, { values }, context) {
            const { path, repositoryId, number } = repositoryOf(subject);
            return app.withToken(
                { installationId: Number(values.installation), repositoryId, permissions: { pull_requests: 'read' } },
                async token => {
                    const response = await ask(context, token, `${path}/pulls/${number}`);
                    if (!response.ok) throw new Error(`pulls ${response.status}`);
                    const { head, base, state, created_at } = (await response.json()) as PullRequestCode;
                    // The repository of a fork can be deleted while the pull request is open.
                    const isForeign = head.repo?.id !== base.repo.id;
                    return {
                        ref: `refs/pull/${number}/head`,
                        commit: head.sha,
                        base: base.ref,
                        openedAt: Date.parse(created_at),
                        ...(isForeign && { isForeign }),
                        ...(!isForeign && state === 'open' && { branch: head.ref }),
                        ...(!isForeign && head.ref === base.repo.default_branch && { isDefault: true as const }),
                    };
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
