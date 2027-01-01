import { App as ClowdyApp } from '@clowdy/app/App';
import { enrolledTransport } from '@clowdy/app/daemon/registry';
import { createWebRoot } from '@clowdy/app/root';
import { ScreenLoader } from '@clowdy/app/shared/ScreenLoader';
import * as m from '@clowdy/i18n/messages';
import { useEffect, useState } from 'react';

import { isNativeMobile } from './native/clowdyNative';
import { mobileBackends } from './native/mobileBackends';
import { mobileOta } from './native/mobileOta';
import { mobileSshKeys } from './native/mobileSshKeys';
import { nativeFetch } from './native/nativeFetch';
import { NativeWebSocket } from './native/nativeWebSocket';
import {
    attachMobileRoot,
    hideLaunchSplash,
    onNotificationClick,
    requestNotificationsOnLaunch,
} from './native/platformBridge';

import type { RootStore } from '@clowdy/app/stores';

export function App() {
    const [root, setRoot] = useState<RootStore | null>(null);
    const [failed, setFailed] = useState(false);
    useEffect(() => {
        // React runs, so the bundle works. It never waits for the network: an app opened offline must not be rolled back.
        if (isNativeMobile()) void mobileOta.confirmBoot().catch(() => undefined);
    }, []);
    useEffect(() => {
        let active = true;
        let dispose: (() => void) | undefined;
        async function boot() {
            const created =
                import.meta.env.DEV && new URLSearchParams(location.search).get('fixtures') === 'static'
                    ? await (await import('@clowdy/app/root')).createDesktopRoot()
                    : createWebRoot({
                          ownsSignIn: true,
                          canContinueLocally: false,
                          backendsBridge: mobileBackends.bridge,
                          createEnrolledTransport: binding =>
                              enrolledTransport(binding, { fetch: nativeFetch, WebSocket: NativeWebSocket }),
                          onNotificationClick,
                          sshKeysBridge: isNativeMobile() ? mobileSshKeys.bridge : undefined,
                      });
            if (!active) {
                created.dispose();
                return;
            }
            const detach = attachMobileRoot(created.root);
            dispose = () => {
                detach();
                created.dispose();
            };
            setRoot(created.root);
        }
        void boot().catch(() => {
            if (active) {
                setFailed(true);
                hideLaunchSplash();
            }
        });
        return () => {
            active = false;
            dispose?.();
        };
    }, []);
    if (failed) return <div role="alert">Couldn't open Clowdy</div>;
    return root ? <Workspace root={root} /> : <ScreenLoader fullScreen label={m.desktop_loading_spaces()} />;
}

function Workspace({ root }: { root: RootStore }) {
    useEffect(() => {
        hideLaunchSplash();
        void requestNotificationsOnLaunch();
    }, []);
    return <ClowdyApp root={root} />;
}
