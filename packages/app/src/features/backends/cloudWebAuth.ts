import { isConnected } from './backendsView';

import type { BackendConnection } from '../../bridge/backends';
import type { WebAuthBridge } from '../../bridge/webAuth';
import type { Backends } from './backendsStore';

class CloudWebAuthError extends Error {
    constructor(
        message: string,
        readonly status?: number
    ) {
        super(message);
    }
}

/**
 * Exposes the Cloud Account, Organization, People, and Invitation endpoints (`/v1/*`) via the shared `WebAuthBridge`
 * interface so Desktop clients signed into Clowdy Cloud get the same Cloud settings UI as Web.
 */
export function createCloudWebAuth(store: Backends, connection: BackendConnection): WebAuthBridge {
    const connectionId = connection.id;
    const expectedBackendId = connection.backendId;
    const expectedUserId = connection.user?.id;
    const expectedUrl = connection.url;
    const baseUrl = connection.url.replace(/\/$/, '');

    const assertActive = (): BackendConnection => {
        const current = store.connectionOf(connectionId);
        if (
            !expectedBackendId ||
            !expectedUserId ||
            !expectedUrl ||
            !current ||
            !isConnected(current) ||
            current.backendId !== expectedBackendId ||
            current.user?.id !== expectedUserId ||
            current.url !== expectedUrl
        ) {
            throw new CloudWebAuthError('Your cloud session changed', 401);
        }
        return current;
    };

    const requireParam = (value: unknown, label: string): string => {
        const text = typeof value === 'string' ? value.trim() : '';
        if (!text) throw new CloudWebAuthError(`Missing ${label}`, 400);
        return text;
    };

    const request = async <T = unknown>(path: string, body?: object): Promise<T> => {
        assertActive();
        const url = new URL(`http://local/${path}`);
        const route = url.pathname.replace(/^\/+/, '');
        const query = url.search;
        const call = async <R>(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', endpoint: string, payload?: object) => {
            const response = await store.request<R>(connectionId, method, endpoint, payload);
            assertActive();
            return response as unknown as T;
        };

        if (!body) {
            if (route === 'directory') return call('GET', '/v1/directory');
            if (route === 'profile') return call('GET', '/v1/profile');
            if (route === 'credentials') return call('GET', '/v1/credentials');
            if (route === 'sessions') {
                try {
                    return await call('GET', '/v1/sessions');
                } catch (error) {
                    if ((error as { status?: number })?.status === 404) return [] as unknown as T;
                    throw error;
                }
            }
            if (route === 'account') {
                try {
                    return await call('GET', '/v1/account');
                } catch (error) {
                    if ((error as { status?: number })?.status !== 404) throw error;
                }
                const dir = await store.request<{ account: { id: string; name: string; email?: string | null } }>(
                    connectionId,
                    'GET',
                    '/v1/directory'
                );
                assertActive();
                return {
                    id: dir.account.id,
                    name: dir.account.name,
                    login: null,
                    email: dir.account.email ?? null,
                } as unknown as T;
            }
            if (route === 'social/identities') {
                try {
                    return await call('GET', '/v1/account/social/identities');
                } catch (error) {
                    if ((error as { status?: number })?.status === 404)
                        return { password: true, identities: [] } as unknown as T;
                    throw error;
                }
            }
            if (route === 'members') return call('GET', `/v1/members${query}`);
            if (route === 'invitations') return call('GET', `/v1/invitations${query}`);
            throw new CloudWebAuthError(`Unsupported cloud GET route: ${path}`, 404);
        }

        const payload = body as Record<string, unknown>;
        if (route === 'profile') return call('POST', '/v1/profile', payload);
        if (route === 'email') return call('POST', '/v1/account/email', payload);
        if (route === 'recover') return call('POST', '/v1/account/recover', payload);
        if (route === 'social/unlink') return call('POST', '/v1/account/social/unlink', payload);
        if (route === 'organizations') return call('POST', '/v1/organizations', payload);
        if (route === 'organizations/update') {
            const teamId = requireParam(payload.teamId, 'teamId');
            return call('PATCH', `/v1/organizations/${encodeURIComponent(teamId)}`, { name: payload.name });
        }
        if (route === 'spaces') return call('POST', '/v1/spaces', payload);
        if (route === 'spaces/update') {
            const spaceId = requireParam(payload.spaceId, 'spaceId');
            const patch: Record<string, unknown> = {};
            if (payload.name !== undefined) patch.name = payload.name;
            if (payload.targetTeamId !== undefined) patch.teamId = payload.targetTeamId;
            return call('PATCH', `/v1/spaces/${encodeURIComponent(spaceId)}`, patch);
        }
        if (route === 'spaces/delete')
            return call('DELETE', `/v1/spaces/${encodeURIComponent(requireParam(payload.spaceId, 'spaceId'))}`);
        if (route === 'members') return call('POST', '/v1/members', payload);
        if (route === 'invitations') return call('POST', '/v1/invitations', payload);
        if (route === 'invitations/revoke') return call('POST', '/v1/invitations/revoke', payload);
        if (route === 'invitations/accept') {
            const id = requireParam(payload.id, 'invitation id');
            return call('POST', `/v1/invitations/${encodeURIComponent(id)}/accept`, {});
        }
        if (route === 'invitations/decline') {
            const id = requireParam(payload.id, 'invitation id');
            return call('POST', `/v1/invitations/${encodeURIComponent(id)}/decline`, {});
        }
        if (route === 'revoke') return call('POST', '/v1/sessions/revoke', payload);
        if (route === 'revoke-others') return call('POST', '/v1/sessions/revoke-others', {});
        if (route === 'credential-revoke') return call('POST', '/v1/credentials/revoke', payload);
        if (route === 'logout') {
            await store.bridge?.signOut(connectionId);
            return { ok: true } as unknown as T;
        }
        throw new CloudWebAuthError(`Unsupported cloud POST route: ${path}`, 404);
    };

    return {
        get session() {
            const current = store.connectionOf(connectionId);
            return {
                backendId: current?.backendId ?? expectedBackendId ?? '',
                userId: current?.user?.id ?? '',
                csrf: '',
                expiresAt: Number.MAX_SAFE_INTEGER,
            };
        },
        capabilities: {
            providers: [],
            emailVerification: false,
            passwordRecovery: false,
            canCreateOrganization: true,
            browserAccount: false,
            externalAccountUrl: `${baseUrl}/account`,
        },
        webUrl: baseUrl,
        request,
        // The desktop logout request already signs out through the bridge and publishes the updated connection.
        onSignedOut: () => undefined,
        onAccountChange: () => {
            void store.refresh();
        },
        statusOfError: error => (error as { status?: number } | undefined)?.status,
    };
}
