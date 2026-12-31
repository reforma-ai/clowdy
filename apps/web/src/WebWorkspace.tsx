import { App as ClowdyWorkspaceApp } from '@clowdy/app/App';
import { createWebBackendsBridge } from '@clowdy/app/features/backends';
import { notificationPreferences, registerMobilePlatformHooks } from '@clowdy/app/platform/mobileHooks';
import { createWebRoot } from '@clowdy/app/root';
import { ScreenLoader } from '@clowdy/app/shared/ScreenLoader';
import * as m from '@clowdy/i18n/messages';
import { observable, reaction, runInAction } from 'mobx';
import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

import { AuthError, auth, type Session } from './auth';
import { detectWebPushEnvironment, WebPushController } from './webPush';

import type { NotificationTarget } from '@clowdy/app/bridge/bridge';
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

        const webPushEnv = detectWebPushEnvironment();
        let webPush: WebPushController | undefined;
        let unregisterMobileHooks: (() => void) | undefined;
        let stopWebPush: (() => void) | undefined;
        let stopChatWatch: (() => void) | undefined;
        let stopVisibilityWatch: (() => void) | undefined;

        const notificationListeners = new Set<(target: NotificationTarget) => void>();
        let pendingNotification: NotificationTarget | undefined;
        const dispatchNotificationTarget = (target: NotificationTarget) => {
            if (!active) return;
            if (!notificationListeners.size) pendingNotification = target;
            for (const listener of notificationListeners) listener(target);
        };
        const onNotificationClick = (listener: (target: NotificationTarget) => void) => {
            notificationListeners.add(listener);
            if (pendingNotification) {
                const target = pendingNotification;
                pendingNotification = undefined;
                listener(target);
            }
            return () => {
                notificationListeners.delete(listener);
            };
        };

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
                await webPush?.signOut();
                try {
                    await auth('logout', {}, sessionRef.current.csrf);
                } catch (error) {
                    if (isCurrentSession() && !(error instanceof AuthError && error.status === 401)) {
                        void webPush?.resumeAfterFailedSignOut();
                    }
                    throw error;
                }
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

        if (webPushEnv.mode === 'mobile-pwa') {
            webPush = new WebPushController({
                bridge: controller.bridge,
                onTap: dispatchNotificationTarget,
                onPushShown: ({ chatId }) => {
                    const store = rootRef.current;
                    if (
                        !store ||
                        document.visibilityState !== 'visible' ||
                        !document.hasFocus() ||
                        notificationPreferences.notificationInOpenChat ||
                        !store.showsProjectScreen
                    ) {
                        return;
                    }
                    const ui = store.selectedProjectUi;
                    if (!ui || ui.draft || ui.sidePanelCoversChat || ui.runId || ui.chatId !== chatId) return;
                    void webPush?.clearDeliveredForChat(chatId);
                },
            });
            unregisterMobileHooks = registerMobilePlatformHooks({
                notifications: webPush.createNotificationsHook(),
            });
        } else if (webPushEnv.mode === 'mobile-browser') {
            unregisterMobileHooks = registerMobilePlatformHooks({
                webPushInstallHint: { platform: webPushEnv.platform },
            });
        }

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
            request: <T = unknown>(path: string, body?: object): Promise<T> => {
                if (!isCurrentSession()) return Promise.reject(new AuthError(401));
                const csrf = body ? sessionRef.current.csrf : undefined;
                if (webPush && (path === 'logout' || path === 'revoke-all')) {
                    const activeWebPush = webPush;
                    return activeWebPush.signOut().then(() =>
                        auth<T>(path, body, csrf).catch(error => {
                            if (isCurrentSession() && !(error instanceof AuthError && error.status === 401)) {
                                void activeWebPush.resumeAfterFailedSignOut();
                            }
                            throw error;
                        })
                    );
                }
                return auth<T>(path, body, csrf);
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
            ...(webPush && { onNotificationClick }),
        });
        rootRef.current = created.root;
        setRoot(created.root);

        if (webPush) {
            const activeWebPush = webPush;
            stopWebPush = activeWebPush.start();
            const pageVisible = observable.box(document.visibilityState !== 'hidden');
            const updateVisibility = () => {
                runInAction(() => pageVisible.set(document.visibilityState !== 'hidden'));
            };
            document.addEventListener('visibilitychange', updateVisibility);
            window.addEventListener('focus', updateVisibility);
            stopVisibilityWatch = () => {
                document.removeEventListener('visibilitychange', updateVisibility);
                window.removeEventListener('focus', updateVisibility);
            };
            stopChatWatch = reaction(
                () => {
                    if (!pageVisible.get() || !created.root.showsProjectScreen) return undefined;
                    const ui = created.root.selectedProjectUi;
                    if (!ui || ui.draft || !ui.chatId) return undefined;
                    return ui.chatId;
                },
                chatId => {
                    if (chatId) void activeWebPush.remove({ chatId });
                },
                { fireImmediately: true }
            );
        }

        return () => {
            active = false;
            appliedRouteRef.current = null;
            rootRef.current = null;
            setRoot(null);
            stopChatWatch?.();
            stopVisibilityWatch?.();
            stopWebPush?.();
            unregisterMobileHooks?.();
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
