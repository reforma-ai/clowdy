import { App as ClowdyWorkspaceApp } from '@clowdy/app/App';
import { createWebBackendsBridge } from '@clowdy/app/features/backends';
import { createWebRoot } from '@clowdy/app/root';
import { ScreenLoader } from '@clowdy/app/shared/ScreenLoader';
import * as m from '@clowdy/i18n/messages';
import { reaction } from 'mobx';
import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

import { AuthError, auth, type Session } from './auth';

import type { WebAuthBridge, WebAuthCapabilities } from '@clowdy/app/bridge/webAuth';
import type { RootStore } from '@clowdy/app/stores';

export interface WebWorkspaceProps {
    session: Session;
    capabilities: WebAuthCapabilities;
    getToken: () => string | null;
    refreshToken: (expected?: { backendId: string; userId: string }) => Promise<string | null>;
    onTokenChange: (listener: (token: string) => void) => () => void;
    onSignedOut: () => void;
    onAccountChange: () => void;
}

const ORG_ADMIN_ROUTE = /^\/o\/([a-z0-9]{6})\/(?:(spaces)(?:\/([A-Za-z0-9_-]+))?|(people))$/;

export function WebWorkspace({
    session,
    capabilities,
    getToken,
    refreshToken,
    onTokenChange,
    onSignedOut,
    onAccountChange,
}: WebWorkspaceProps) {
    const location = useLocation();
    const navigate = useNavigate();
    const [root, setRoot] = useState<RootStore | null>(null);
    const rootRef = useRef<RootStore | null>(null);
    const sessionRef = useRef(session);
    sessionRef.current = session;
    const latest = useRef({ getToken, refreshToken, onTokenChange, onSignedOut, onAccountChange, capabilities });
    latest.current = { getToken, refreshToken, onTokenChange, onSignedOut, onAccountChange, capabilities };
    const appliedRouteRef = useRef<string | null>(null);

    useEffect(() => {
        let active = true;
        const expectedBackendId = session.backendId;
        const expectedUserId = session.userId;
        const isCurrentSession = () =>
            active &&
            sessionRef.current.backendId === expectedBackendId &&
            sessionRef.current.userId === expectedUserId;

        const controller = createWebBackendsBridge({
            origin: window.location.origin,
            initialSession: { backendId: session.backendId, userId: session.userId },
            getToken: () => (isCurrentSession() ? latest.current.getToken() : null),
            refreshToken: () =>
                isCurrentSession()
                    ? latest.current.refreshToken({ backendId: expectedBackendId, userId: expectedUserId })
                    : Promise.resolve(null),
            onSignOut: async () => {
                if (!isCurrentSession()) return;
                await auth('logout', {}, sessionRef.current.csrf);
                latest.current.onSignedOut();
            },
            onOpenAdministration: scope => {
                const store = rootRef.current;
                if (!store || !isCurrentSession()) return;
                if (scope?.organizationId) {
                    store.setActiveOrganization(scope.organizationId);
                    store.ui.openOrganizationSettings(
                        scope.organizationId,
                        scope.spaceId ? 'projects' : 'organization',
                        scope.spaceId ?? null
                    );
                } else {
                    store.ui.openSettings('account');
                }
            },
        });

        const webAuth: WebAuthBridge = {
            get session() {
                const current = sessionRef.current;
                return {
                    backendId: current.backendId,
                    userId: current.userId,
                    csrf: current.csrf,
                    expiresAt: current.expiresAt,
                };
            },
            get capabilities() {
                return latest.current.capabilities;
            },
            request: (path, body) => {
                if (!isCurrentSession()) return Promise.reject(new AuthError(401));
                return auth(path, body, body ? sessionRef.current.csrf : undefined);
            },
            onSignedOut: () => {
                if (active) latest.current.onSignedOut();
            },
            onAccountChange: () => {
                if (active) latest.current.onAccountChange();
            },
            statusOfError: cause => (cause instanceof AuthError ? cause.status : undefined),
        };

        const created = createWebRoot({
            backendsBridge: controller.bridge,
            webAuth,
            onTokenChange: listener =>
                latest.current.onTokenChange(nextToken => {
                    if (isCurrentSession()) listener(nextToken);
                }),
        });
        rootRef.current = created.root;
        setRoot(created.root);

        return () => {
            active = false;
            appliedRouteRef.current = null;
            rootRef.current = null;
            setRoot(null);
            created.dispose();
        };
    }, [session.backendId, session.userId]);

    useEffect(() => {
        if (!root) return;
        if (appliedRouteRef.current === location.pathname) return;
        if (location.pathname === '/account') {
            appliedRouteRef.current = '/organizations';
            root.ui.openSettings('account');
            void navigate('/organizations', { replace: true });
            return;
        }
        const match = ORG_ADMIN_ROUTE.exec(location.pathname);
        if (!match) {
            appliedRouteRef.current = location.pathname;
            return;
        }
        appliedRouteRef.current = location.pathname;
        const [, shortId, spacesSection, spaceId] = match;
        root.ui.openOrganizationSettings(
            shortId!,
            spacesSection ? 'projects' : 'organization',
            spacesSection ? (spaceId ?? null) : null
        );
    }, [root, location.pathname, navigate]);

    useEffect(() => {
        if (!root) return;
        const match = ORG_ADMIN_ROUTE.exec(location.pathname);
        if (!match) return;
        const shortId = match[1]!;
        return reaction(
            () => root.organizations.find(org => org.shortId === shortId)?.id ?? null,
            orgId => {
                if (orgId) root.setActiveOrganization(orgId);
            },
            { fireImmediately: true }
        );
    }, [root, location.pathname]);

    if (!root) {
        return <ScreenLoader fullScreen label={m.desktop_loading_spaces()} />;
    }

    return <ClowdyWorkspaceApp root={root} />;
}
