import { BACKEND_PROTOCOL_VERSION } from '@clowdy/protocol';
import { z } from 'zod';

import {
    authRequestEmailSchema,
    authSocialUnlinkSchema,
    emailLocaleSchema,
    sessionDeviceSchema,
} from '../../auth/schemas';
import { queryOne } from '../../database';
import { BackendError } from '../../errors';
import { explicitLocale } from '../../locale';
import { pushRegistrationSchema, webPushRegistrationSchema } from '../../push/service';
import { AUTH_RATE_ACCOUNT_LIMIT } from '../rateLimit';
import { emptyBodySchema, parseJson, profileUpdateSchema } from '../validation';
import { AfterBackendCommit } from './types';

import type { BackendRouteServices, RouteEntry } from './types';

const createUserSchema = z.strictObject({
    name: z.string(),
});

const setUserStateSchema = z.strictObject({
    disabled: z.boolean(),
});

const clientTrustRequestSchema = z.strictObject({
    name: z.string().optional(),
    numberMatch: z.boolean().optional(),
});

const clientTrustRequestIdSchema = z.strictObject({
    requestId: z.string(),
});
const clientTrustCodeSchema = clientTrustRequestIdSchema.extend({ ifUnissued: z.boolean().optional() });

const clientTrustConfirmSchema = z.strictObject({
    requestId: z.string(),
    code: z.string(),
});

const clientTrustApproveSchema = z.strictObject({
    requestId: z.string(),
    number: z.string(),
});

const physicalConfirmDesktopSchema = z.strictObject({
    desktopToken: z.unknown(),
    name: z.string().optional(),
});

const revokeByIdSchema = z.strictObject({
    id: z.string().min(1),
});

export function usersAndAuthRoutes(services: BackendRouteServices): RouteEntry[] {
    const { store, auth, limiter, profiles, publicAccounts, publicAuth, social, clientTrust, hub, push, tunnel } =
        services;
    const publicOrigin = () => publicAuth?.config.publicOrigin ?? '';

    return [
        [
            'GET',
            /^\/v1\/account$/,
            async ({ tx, actor }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                const origin = publicOrigin();
                const caps = publicAccounts?.capabilities(origin);
                const account = publicAccounts
                    ? await publicAccounts.account(tx, actor.userId)
                    : (await queryOne<{ id: string; name: string }>(tx, 'SELECT id, name FROM users WHERE id=$1', [
                          actor.userId,
                      ])) && {
                          id: actor.userId,
                          name: (await queryOne<{ name: string }>(tx, 'SELECT name FROM users WHERE id=$1', [
                              actor.userId,
                          ]))!.name,
                          login: null,
                          email: null,
                      };
                if (!account) throw new BackendError('not_found');
                return {
                    ...account,
                    capabilities: {
                        providers: caps?.providers ?? [],
                        emailVerification: Boolean(caps?.emailVerification),
                        passwordRecovery: Boolean(caps?.passwordRecovery),
                    },
                };
            },
        ],
        [
            'POST',
            /^\/v1\/account\/email$/,
            async ({ tx, actor, body }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                const origin = publicOrigin();
                if (!publicAccounts?.capabilities(origin).emailVerification) throw new BackendError('not_found');
                limiter.consume(`user:${actor.userId}`, AUTH_RATE_ACCOUNT_LIMIT);
                const { email, password } = parseJson(body, authRequestEmailSchema);
                const locale = explicitLocale(body.locale) ?? (await store.preferredLocale(tx, actor.userId)) ?? 'en';
                return new AfterBackendCommit(() =>
                    publicAccounts.requestEmail(origin, actor.userId, email, password, locale)
                );
            },
        ],
        [
            'POST',
            /^\/v1\/account\/recover$/,
            async ({ tx, actor, body }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                const origin = publicOrigin();
                if (!publicAccounts?.capabilities(origin).passwordRecovery) throw new BackendError('not_found');
                limiter.consume(`user:${actor.userId}`, AUTH_RATE_ACCOUNT_LIMIT);
                const { email } = parseJson(body, emailLocaleSchema);
                const account = await publicAccounts.account(tx, actor.userId);
                if (!account.email || account.email.toLowerCase() !== email.trim().toLowerCase()) {
                    throw new BackendError('invalid', 'Use your verified account email');
                }
                const verifiedEmail = account.email;
                const locale = explicitLocale(body.locale) ?? (await store.preferredLocale(tx, actor.userId)) ?? 'en';
                return new AfterBackendCommit(() => publicAccounts.recover(origin, verifiedEmail, locale));
            },
        ],
        [
            'GET',
            /^\/v1\/account\/social\/identities$/,
            async ({ tx, actor }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                if (!social) throw new BackendError('not_found');
                return social.signIn(tx, actor.userId);
            },
        ],
        [
            'POST',
            /^\/v1\/account\/social\/unlink$/,
            async ({ tx, actor, body }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                if (!social) throw new BackendError('not_found');
                limiter.consume(`user:${actor.userId}`, AUTH_RATE_ACCOUNT_LIMIT);
                const { provider } = parseJson(body, authSocialUnlinkSchema);
                return social.unlink(tx, publicOrigin(), actor.userId, provider);
            },
        ],
        [
            'PUT',
            /^\/v1\/session\/device$/,
            async ({ tx, actor, token, body }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                const identity = await auth.clientIdentity(tx, actor.userId, token);
                if (identity.kind !== 'desktop') throw new BackendError('forbidden');
                const device = parseJson(body, sessionDeviceSchema);
                await auth.updateSessionDevice(tx, actor.userId, identity.id, device);
                return { ok: true };
            },
        ],
        [
            'GET',
            /^\/v1\/session\/push$/,
            async ({ tx, actor, token }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                await auth.clientIdentity(tx, actor.userId, token);
                return { web: push.webConfig() };
            },
        ],
        [
            'PUT',
            /^\/v1\/session\/push$/,
            async ({ tx, actor, token, body }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                const identity = await auth.clientIdentity(tx, actor.userId, token);
                if (identity.kind === 'browser') {
                    if (body.platform !== 'web') throw new BackendError('forbidden');
                    const registration = parseJson(body, webPushRegistrationSchema);
                    return { active: await push.registerWeb(tx, identity.id, registration) };
                }
                const registration = parseJson(body, pushRegistrationSchema);
                return { active: await push.register(tx, identity.id, registration) };
            },
        ],
        [
            'DELETE',
            /^\/v1\/session\/push$/,
            async ({ tx, actor, token }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                const identity = await auth.clientIdentity(tx, actor.userId, token);
                if (identity.kind === 'browser') await push.unregisterWeb(tx, identity.id);
                else await push.unregister(tx, identity.id);
                return { ok: true };
            },
        ],
        [
            'GET',
            /^\/v1\/identity$/,
            async ({ tx, actor }) => {
                const userId =
                    actor.kind === 'client'
                        ? actor.userId
                        : actor.kind === 'worker'
                          ? (
                                await tx.one<{ ownerUserId: string }>(
                                    'SELECT "ownerUserId" FROM machines WHERE id=$1 AND "revokedAt" IS NULL',
                                    [actor.machineId]
                                )
                            )?.ownerUserId
                          : undefined;
                const user = userId === undefined ? undefined : await profiles.identityUser(tx, userId);
                return {
                    backendId: store.backendId,
                    protocol: BACKEND_PROTOCOL_VERSION,
                    principal: actor,
                    // A machine only puts its owner's name into commits.
                    ...(user && { user: actor.kind === 'worker' ? { ...user, avatar: undefined } : user }),
                };
            },
        ],
        ['GET', /^\/v1\/users$/, ({ tx, actor, query }) => store.users(tx, actor, query.get('teamId') ?? undefined)],
        [
            'POST',
            /^\/v1\/users$/,
            ({ tx, actor, body }) => {
                store.assertAdmin(actor);
                const { name } = parseJson(body, createUserSchema);
                return store.createUser(tx, actor, name);
            },
        ],
        [
            'POST',
            /^\/v1\/users\/([^/]+)\/state$/,
            async ({ tx, actor, params: [user], body }) => {
                store.assertAdmin(actor);
                const { disabled } = parseJson(body, setUserStateSchema);
                const view = await store.setUserDisabled(tx, actor, user!, disabled);
                // The account's machines act for it: their connections close and reconnect is refused until it is enabled.
                if (!view.disabled) return view;
                const machineIds = await tx.all<{ id: string }>(
                    'SELECT id FROM machines WHERE "ownerUserId"=$1 AND "revokedAt" IS NULL',
                    [user!]
                );
                return new AfterBackendCommit(() => {
                    for (const { id } of machineIds) hub.disconnect(id);
                    return view;
                });
            },
        ],
        [
            'POST',
            /^\/v1\/users\/([^/]+)\/credentials$/,
            ({ tx, actor, params: [user], body }) => {
                parseJson(body, emptyBodySchema);
                return store.resetCredential(tx, actor, user!);
            },
        ],
        [
            'GET',
            /^\/v1\/profile$/,
            ({ tx, actor }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                return profiles.get(tx, actor.userId);
            },
        ],
        [
            'POST',
            /^\/v1\/profile$/,
            ({ tx, actor, body }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                const input = parseJson(body, profileUpdateSchema);
                return profiles.update(tx, actor.userId, input);
            },
        ],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/members\/([^/]+)\/profile$/,
            async ({ tx, actor, params: [space, user] }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                await store.spaceFor(tx, actor, space!);
                if (!(await store.access.canUseSpace(tx, space!, user!))) throw new BackendError('not_found');
                const avatar = await profiles.avatar(tx, user!);
                return { avatar: avatar.kind === 'gravatar' ? { kind: 'gaze' } : avatar };
            },
        ],
        [
            'GET',
            /^\/v1\/client-trust$/,
            ({ tx, actor, credentialId }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                return clientTrust.status(tx, actor.userId, credentialId);
            },
        ],
        [
            'POST',
            /^\/v1\/client-trust\/request$/,
            async ({ tx, actor, credentialId, body }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                limiter.consume(`client-trust:${actor.userId}`, AUTH_RATE_ACCOUNT_LIMIT);
                const input = parseJson(body, clientTrustRequestSchema);
                return await clientTrust.request(tx, actor.userId, credentialId, input);
            },
        ],
        [
            'POST',
            /^\/v1\/client-trust\/code$/,
            async ({ tx, actor, credentialId, body }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                limiter.consume(`client-trust:${actor.userId}`, AUTH_RATE_ACCOUNT_LIMIT);
                const { requestId, ifUnissued } = parseJson(body, clientTrustCodeSchema);
                return await clientTrust.code(tx, actor.userId, credentialId, requestId, ifUnissued);
            },
        ],
        [
            'POST',
            /^\/v1\/client-trust\/confirm$/,
            async ({ tx, actor, credentialId, body }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                limiter.consume(`client-trust:${actor.userId}`, AUTH_RATE_ACCOUNT_LIMIT);
                const { requestId, code } = parseJson(body, clientTrustConfirmSchema);
                const result = await clientTrust.confirm(tx, actor.userId, credentialId, requestId, code);
                if (!result) throw new BackendError('invalid');
                return { ok: true };
            },
        ],
        [
            'POST',
            /^\/v1\/client-trust\/approve$/,
            async ({ tx, actor, credentialId, body }) => {
                if (actor.kind !== 'client' || !credentialId) throw new BackendError('forbidden');
                limiter.consume(`client-trust-approve:${credentialId}`, AUTH_RATE_ACCOUNT_LIMIT);
                const { requestId, number } = parseJson(body, clientTrustApproveSchema);
                const result = await clientTrust.approveNumber(tx, actor.userId, credentialId, requestId, number);
                if (result === true) return { ok: true };
                return new AfterBackendCommit(() => {
                    throw new BackendError(
                        result,
                        result === 'rate_limited'
                            ? 'Too many attempts for this sign-in request'
                            : 'The number does not match'
                    );
                });
            },
        ],
        [
            'GET',
            /^\/v1\/client-trust\/physical-requests$/,
            ({ tx, actor, token }) => {
                if (actor.kind !== 'worker') throw new BackendError('forbidden');
                return clientTrust.physicalRequests(tx, token);
            },
        ],
        [
            'POST',
            /^\/v1\/client-trust\/physical-code$/,
            ({ tx, actor, token, body }) => {
                if (actor.kind !== 'worker') throw new BackendError('forbidden');
                limiter.consume(`physical-trust:${actor.machineId}`, AUTH_RATE_ACCOUNT_LIMIT);
                const { requestId, ifUnissued } = parseJson(body, clientTrustCodeSchema);
                return clientTrust.physicalCode(tx, token, requestId, ifUnissued);
            },
        ],
        [
            'POST',
            /^\/v1\/client-trust\/physical-confirm-desktop$/,
            ({ tx, actor, token, body }) => {
                if (actor.kind !== 'worker') throw new BackendError('forbidden');
                limiter.consume(`physical-trust:${actor.machineId}`, AUTH_RATE_ACCOUNT_LIMIT);
                const { desktopToken, name } = parseJson(body, physicalConfirmDesktopSchema);
                return clientTrust.confirmLocalDesktop(tx, token, desktopToken, name);
            },
        ],
        [
            'DELETE',
            /^\/v1\/client-trust\/([^/]+)$/,
            async ({ tx, actor, credentialId, params: [id] }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                await clientTrust.revoke(tx, actor.userId, credentialId, id!);
                return { ok: true };
            },
        ],
        [
            'GET',
            /^\/v1\/sessions$/,
            async ({ tx, actor, token }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                const identity = await auth.clientIdentity(tx, actor.userId, token);
                return auth.sessions(tx, actor.userId, identity.kind === 'browser' ? identity.id : undefined);
            },
        ],
        [
            'POST',
            /^\/v1\/sessions\/revoke$/,
            async ({ tx, actor, body }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                const { id } = parseJson(body, revokeByIdSchema);
                await auth.revoke(tx, actor.userId, id);
                return { ok: true };
            },
        ],
        [
            'POST',
            /^\/v1\/sessions\/revoke-others$/,
            async ({ tx, actor, token, body }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                parseJson(body, emptyBodySchema);
                const machines = await auth.revokeOthers(
                    tx,
                    actor.userId,
                    await auth.clientIdentity(tx, actor.userId, token)
                );
                return new AfterBackendCommit(async () => {
                    for (const id of machines) hub.disconnect(id);
                    await tunnel.sweep();
                    return { ok: true };
                });
            },
        ],
        [
            'GET',
            /^\/v1\/credentials$/,
            async ({ tx, actor, token }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                const identity = await auth.clientIdentity(tx, actor.userId, token);
                return auth.credentials(tx, actor.userId, identity.kind === 'desktop' ? identity.id : undefined);
            },
        ],
        [
            'POST',
            /^\/v1\/credentials\/revoke$/,
            async ({ tx, actor, body }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                const { id } = parseJson(body, revokeByIdSchema);
                const machines = await auth.revokeCredential(tx, actor.userId, id);
                return new AfterBackendCommit(async () => {
                    for (const id of machines) hub.disconnect(id);
                    await tunnel.sweep();
                    return { ok: true };
                });
            },
        ],
    ];
}
