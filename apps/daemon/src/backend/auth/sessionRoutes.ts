import { BackendError } from '../errors';
import {
    createOrganizationSchema,
    emptyBodySchema,
    issueInvitationSchema,
    type JsonObject,
    parseJson,
    profileUpdateSchema,
    revokeInvitationSchema,
    setMemberSchema,
} from '../http/validation';
import { BackendProfiles } from '../profiles';
import { BackendSettingsService } from '../settings';
import {
    authAcceptInvitationSchema,
    authConfirmEmailSchema,
    authCreateSpaceSchema,
    authDeleteSpaceSchema,
    authDesktopAuthorizeSchema,
    authDesktopGrantSchema,
    authIdSchema,
    authPolicySchema,
    authPreferencesSchema,
    authRequestEmailSchema,
    authSocialUnlinkSchema,
    authSpaceSettingsSchema,
    authUpdateOrganizationSchema,
    authUpdateSpaceSchema,
} from './schemas';

import type { BackendInvitationInput } from '@clowdy/protocol';
import type { BackendAuth } from '../auth';
import type { BackendTransaction } from '../database';
import type { BackendInvitations } from '../invitations';
import type { MailLocale } from '../locale';
import type { BackendPublicAccounts } from '../publicAccounts';
import type { BackendSocialAuth } from '../social';

export interface SessionAuthRouteContext {
    auth: BackendAuth;
    afterMachineRevocation?: (machineIds: readonly string[]) => void | Promise<void>;
    accounts: BackendPublicAccounts;
    social?: BackendSocialAuth;
    invitations: BackendInvitations;
    url: URL;
    path: string;
    origin: string;
    body: JsonObject;
    session: { id: string; userId: string; csrf: string; expiresAt: number };
    actor: { kind: 'client'; backendId: string; userId: string };
    setSessionCookie: (value: string, age: number) => void;
    reply: (payload: unknown) => Response;
    write: <T>(work: (tx: BackendTransaction) => Promise<T>) => Promise<T>;
    read: <T>(work: (tx: BackendTransaction) => Promise<T>) => Promise<T>;
    validateSession: (tx: BackendTransaction) => Promise<unknown>;
    messageLocale: (userId?: string) => Promise<MailLocale | undefined>;
}

export async function handleSessionAuthGet(ctx: SessionAuthRouteContext): Promise<Response> {
    const { auth, accounts, social, invitations, url, path, session, actor, reply, write, read } = ctx;
    if (path === '/auth/profile')
        return reply(await read(async tx => new BackendProfiles(auth.store).get(tx, session.userId)));
    if (path === '/auth/directory') {
        const account = await read(async tx => new BackendProfiles(auth.store).get(tx, session.userId));
        const personalOrganizationId = await write(async tx => accounts.personalOrganization(tx, session.userId));
        const organizations = await read(async tx =>
            Promise.all((await auth.store.teams(tx, actor)).map(team => auth.store.browserOrganization(tx, team)))
        );
        organizations.sort((a, b) => Number(b.id === personalOrganizationId) - Number(a.id === personalOrganizationId));
        const pendingInvitations = await write(async tx => invitations.mine(tx, actor));
        return reply({
            account,
            personalOrganizationId,
            organizations,
            spaces: await read(async tx => auth.store.spaces(tx, actor)),
            ...(pendingInvitations.length > 0 && { pendingInvitations }),
        });
    }
    if (path === '/auth/preferences')
        return reply(await read(async tx => new BackendSettingsService(auth.store).get(tx, actor, 'user')));
    if (path === '/auth/space-settings')
        return reply(
            await read(async tx =>
                new BackendSettingsService(auth.store).resolved(tx, actor, url.searchParams.get('spaceId') ?? '')
            )
        );
    if (path === '/auth/policy')
        return reply(
            await read(async tx =>
                new BackendSettingsService(auth.store).get(tx, actor, 'team', url.searchParams.get('teamId') ?? '')
            )
        );
    if (path === '/auth/invitations')
        return reply(await write(async tx => invitations.list(tx, actor, url.searchParams.get('teamId') ?? '')));
    if (path === '/auth/members') {
        const teamId = url.searchParams.get('teamId') ?? '';
        const memberships = await read(async tx => auth.store.memberships(tx, actor, teamId));
        return reply({
            memberships,
            users: await read(async tx => {
                const profiles = new BackendProfiles(auth.store);
                return Promise.all(
                    (await auth.store.users(tx, actor, teamId)).map(async user => ({
                        ...user,
                        avatar: await profiles.avatar(tx, user.id),
                    }))
                );
            }),
        });
    }
    if (path === '/auth/session') {
        const result = await write(async tx => {
            const csrf = await auth.rotateSessionCsrf(tx, session.id);
            const apiToken = await auth.issueSessionToken(tx, session.userId, session.id, session.expiresAt);
            return { csrf, apiToken };
        });
        return reply({
            backendId: auth.store.backendId,
            userId: session.userId,
            csrf: result.csrf,
            expiresAt: session.expiresAt,
            apiToken: result.apiToken,
        });
    }
    if (path === '/auth/sessions') return reply(await read(async tx => auth.sessions(tx, session.userId, session.id)));
    if (path === '/auth/credentials') return reply(await read(async tx => auth.credentials(tx, session.userId)));
    if (path === '/auth/account') return reply(await read(async tx => accounts.account(tx, session.userId)));
    if (path === '/auth/social/identities' && social)
        return reply(await read(async tx => social.signIn(tx, session.userId)));
    throw new BackendError('not_found');
}

export async function handleSessionAuthPost(ctx: SessionAuthRouteContext): Promise<Response> {
    const {
        auth,
        accounts,
        social,
        invitations,
        path,
        origin,
        body,
        session,
        actor,
        setSessionCookie,
        reply,
        write,
        validateSession,
        messageLocale,
    } = ctx;

    if (path === '/auth/profile') {
        const input = parseJson(body, profileUpdateSchema);
        return reply(await write(async tx => new BackendProfiles(auth.store).update(tx, session.userId, input)));
    }
    if (path === '/auth/spaces') {
        const { teamId, name, personal } = parseJson(body, authCreateSpaceSchema);
        return reply(
            await write(async tx =>
                auth.store.createSpace(tx, actor, teamId, name, {
                    ...(personal === true && { personal: true }),
                })
            )
        );
    }
    if (path === '/auth/spaces/update') {
        const { teamId, spaceId, ...changes } = parseJson(body, authUpdateSpaceSchema);
        return reply(await write(async tx => auth.store.updateSpace(tx, actor, teamId, spaceId, changes)));
    }
    if (path === '/auth/spaces/delete') {
        const { spaceId } = parseJson(body, authDeleteSpaceSchema);
        const finish = await write(async tx => auth.store.deleteSpace(tx, actor, spaceId));
        return reply(await finish());
    }
    if (path === '/auth/preferences') {
        const { values, revision } = parseJson(body, authPreferencesSchema);
        return reply(
            await write(async tx =>
                new BackendSettingsService(auth.store).put(tx, actor, 'user', undefined, { values, revision })
            )
        );
    }
    if (path === '/auth/space-settings') {
        const { spaceId, values, revision } = parseJson(body, authSpaceSettingsSchema);
        return reply(
            await write(async tx =>
                new BackendSettingsService(auth.store).put(tx, actor, 'space', spaceId, { values, revision })
            )
        );
    }
    if (path === '/auth/policy') {
        const { teamId, values, revision } = parseJson(body, authPolicySchema);
        return reply(
            await write(async tx =>
                new BackendSettingsService(auth.store).put(tx, actor, 'team', teamId, { values, revision })
            )
        );
    }
    if (path === '/auth/email') {
        if (!accounts.capabilities(origin).emailVerification) throw new BackendError('not_found');
        const { email, password } = parseJson(body, authRequestEmailSchema);
        return reply(
            await accounts.requestEmail(
                origin,
                session.userId,
                email,
                password,
                await messageLocale(session.userId),
                validateSession
            )
        );
    }
    if (path === '/auth/email/confirm') {
        if (!accounts.capabilities(origin).emailVerification) throw new BackendError('not_found');
        const { token } = parseJson(body, authConfirmEmailSchema);
        return reply(
            await accounts.confirmEmail(
                origin,
                session.userId,
                token,
                await messageLocale(session.userId),
                validateSession
            )
        );
    }
    if (path === '/auth/social/unlink') {
        if (!social) throw new BackendError('not_found');
        const { provider } = parseJson(body, authSocialUnlinkSchema);
        return reply(await write(async tx => social.unlink(tx, origin, session.userId, provider)));
    }
    if (path === '/auth/organizations/update') {
        const { teamId, name } = parseJson(body, authUpdateOrganizationSchema);
        return reply(await write(tx => auth.store.renameOrganization(tx, actor, teamId, name)));
    }
    if (path === '/auth/organizations') {
        if (!accounts.capabilities(origin).organizationCreation) throw new BackendError('not_found');
        const { name } = parseJson(body, createOrganizationSchema);
        return reply(await accounts.createOrganization(origin, session.userId, name, validateSession));
    }
    if (path === '/auth/invitations/accept') {
        const parsed = parseJson(body, authAcceptInvitationSchema);
        if ('id' in parsed)
            return reply(await write(async tx => invitations.acceptById(tx, session.userId, parsed.id)));
        return reply(await write(async tx => invitations.accept(tx, session.userId, parsed.token)));
    }
    if (path === '/auth/invitations/decline') {
        const { id } = parseJson(body, authIdSchema);
        return reply(await write(async tx => invitations.declineById(tx, session.userId, id)));
    }
    if (path === '/auth/invitations') {
        const locale = await messageLocale(session.userId);
        const deliver = await write(async tx => {
            if (typeof body.teamId === 'string') await auth.store.assertTeamAdmin(tx, actor, body.teamId);
            const input = parseJson(body, issueInvitationSchema);
            const invitation = await invitations.issue(tx, actor, input as BackendInvitationInput);
            return accounts.prepareInvitationDelivery(tx, origin, invitation, locale);
        });
        return reply(await deliver());
    }
    if (path === '/auth/invitations/revoke') {
        const { teamId, id } = parseJson(body, revokeInvitationSchema);
        await write(async tx => invitations.revoke(tx, actor, teamId, id));
        return reply({ ok: true });
    }
    if (path === '/auth/members') {
        await write(async tx => {
            if (typeof body.teamId === 'string') await auth.store.assertTeamAdmin(tx, actor, body.teamId);
            const { teamId, userId, membership } = parseJson(body, setMemberSchema);
            await auth.store.setMembership(tx, actor, teamId, userId, membership);
        });
        return reply({ ok: true });
    }
    if (path === '/auth/logout') {
        parseJson(body, emptyBodySchema);
        await write(async tx => auth.revoke(tx, session.userId, session.id));
        setSessionCookie('', 0);
        return reply({ ok: true });
    }
    if (path === '/auth/revoke') {
        const { id } = parseJson(body, authIdSchema);
        await write(async tx => auth.revoke(tx, session.userId, id));
        return reply({ ok: true });
    }
    if (path === '/auth/revoke-others') {
        parseJson(body, emptyBodySchema);
        const machines = await write(async tx =>
            auth.revokeOthers(tx, session.userId, { id: session.id, kind: 'browser' })
        );
        await ctx.afterMachineRevocation?.(machines);
        return reply({ ok: true });
    }
    if (path === '/auth/revoke-all') {
        parseJson(body, emptyBodySchema);
        await write(async tx => auth.revokeAll(tx, session.userId));
        setSessionCookie('', 0);
        return reply({ ok: true });
    }
    if (path === '/auth/credential-revoke') {
        const { id } = parseJson(body, authIdSchema);
        const machines = await write(async tx => auth.revokeCredential(tx, session.userId, id));
        await ctx.afterMachineRevocation?.(machines);
        return reply({ ok: true });
    }
    if (path === '/auth/desktop/authorize') {
        const { id, state, consent, code } = parseJson(body, authDesktopAuthorizeSchema);
        const authorized = await write(tx => auth.authorize(tx, session.userId, id, state, consent === true, code));
        if (!authorized) throw new BackendError('conflict');
        return reply({ ok: true });
    }
    if (path === '/auth/desktop/grant') {
        const { id, state } = parseJson(body, authDesktopGrantSchema);
        return reply(await write(async tx => auth.grant(tx, session.userId, id, state)));
    }
    throw new BackendError('not_found');
}
