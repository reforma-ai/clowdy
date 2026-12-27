import { Button } from '@clowdy/components/Button';
import { PanelEmptyState, PanelLoadingState } from '@clowdy/components/Panel';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import BrowserTab from './BrowserTab';
import { deviceBrowser, onDeviceRouteChanged } from './deviceBrowser';
import { onHostedBrowserLink } from './hostedBrowserLinks';

import type { ProjectId } from '@clowdy/protocol';
import type { DeviceBrowserStatus } from '../../bridge/browser';
import type { Place } from '../sidePanel/currentPlace';

interface DeviceBrowserPageProps {
    daemonId: string;
    uiProjectId: ProjectId;
    /** The project and place on the device, for its tabs and servers. */
    projectId: ProjectId;
    place?: Place;
    /** The device's own browser, for a device or window that cannot browse through it. */
    hosted: ReactNode;
}

/**
 * The Browser tab of another device: this window's native tabs on that device's network when it has a verified route, else the browser that runs on the device. The
 * choice is made when the panel is shown. A route that is lost later leaves its pages here with their error.
 */
export default function DeviceBrowserPage({ daemonId, uiProjectId, projectId, place, hosted }: DeviceBrowserPageProps) {
    const target = useMemo(() => ({ daemonId, space: projectId }), [daemonId, projectId]);
    const browser = useMemo(() => deviceBrowser(target), [target]);
    const [status, setStatus] = useState<DeviceBrowserStatus | 'opening'>(browser ? 'opening' : 'unsupported');
    const attempt = useRef(0);

    const open = useCallback(() => {
        const device = window.desktop?.browser?.device;
        if (!device) return;
        const current = ++attempt.current;
        setStatus('opening');
        device.open(target).then(
            next => {
                if (attempt.current === current) setStatus(next);
            },
            () => {
                if (attempt.current === current) setStatus('unavailable');
            }
        );
    }, [target]);

    useEffect(() => {
        open();
        return () => {
            attempt.current++;
        };
    }, [open]);

    useEffect(
        () => (status === 'unavailable' ? onDeviceRouteChanged(target, open) : undefined),
        [status, target, open]
    );

    useEffect(() => {
        if (status !== 'native' || !browser) return;
        return onHostedBrowserLink({ uiProjectId, daemonId, nativeProjectId: projectId }, url => {
            void browser
                .command({ type: 'new', url })
                .catch(() => toast.error({ message: m.desktop_conversation_couldn_t_open_the_link() }));
        });
    }, [status, browser, uiProjectId, daemonId, projectId]);

    if (status === 'opening') return <PanelLoadingState />;
    if (status === 'unsupported' || !browser) return hosted;
    if (status === 'unavailable')
        return (
            <PanelEmptyState
                title={m.desktop_connections_couldn_t_open_a_browser_tab()}
                action={
                    <Button variant="bordered" onPress={open}>
                        {m.desktop_retry()}
                    </Button>
                }
            />
        );
    return <BrowserTab device={{ browser, projectId, place }} />;
}
