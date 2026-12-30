import * as m from '@clowdy/i18n/messages';
import { useEffect, useState } from 'react';

import { parseEnrolledDaemonId } from '../../bridge/daemons';
import { displayError } from '../../shared/i18nDaemon';

import type { Transport } from '../../daemon/transport';
import type { RootStore } from '../../stores/RootStore';

export interface DeviceChoice {
    daemonId: string;
    name: string;
    /** The account it is reached through; none for this computer. */
    connectionId?: string;
    /** The user chose it, and it cannot be reached now: it stays the choice, so that no other device takes its place. */
    isUnavailable?: boolean;
}

export type DeviceConnection =
    | { status: 'ready'; transport: Transport; error?: undefined; retry: () => void }
    | { status: 'none' | 'connecting'; transport?: undefined; error?: undefined; retry: () => void }
    | { status: 'failed'; transport?: undefined; error: string; retry: () => void };

/**
 * The devices of the user that Clowdy can set up now, and which of them `chosenId` is. A device reached both over Cloud and SSH is one device: when the chosen
 * route is gone, the other one stands for it. A chosen device that is not among them is added as unavailable and stays chosen.
 */
export function deviceChoices(
    root: RootStore,
    chosenId?: string,
    /** Only the devices of this account, and this computer. */
    backendId?: string
): { devices: DeviceChoice[]; chosenId?: string } {
    // The web version has no computer of its own.
    if (chosenId === root.daemons.primaryId && root.cloudOnly) chosenId = undefined;
    const available = root
        .availableCreateMachines({ ownerOnly: true, backendId, ...(chosenId && { preferredDaemonId: chosenId }) })
        .filter(device => device.isLocal || !backendId || device.backendId === backendId);
    const devices: DeviceChoice[] = available.map(({ daemonId, name, connectionId }) => ({
        daemonId,
        name,
        connectionId,
    }));
    if (!chosenId || devices.some(device => device.daemonId === chosenId)) return { devices, chosenId };

    const route = parseEnrolledDaemonId(chosenId);
    const key =
        route && root.deviceIdentityKey(root.backends?.connectionOf(route.connectionId)?.backendId, route.machineId);
    const other = available.find(
        device => key !== undefined && root.deviceIdentityKey(device.backendId, device.machineId) === key
    );
    if (other) return { devices, chosenId: other.daemonId };
    return {
        devices: [
            ...devices,
            {
                daemonId: chosenId,
                name: root.daemonLabel(chosenId),
                connectionId: route?.connectionId,
                isUnavailable: true,
            },
        ],
        chosenId,
    };
}

/** The transport of a device while it is connected. This computer has no connection to open: the window itself says when its daemon is gone. */
export function connectedTransport(root: RootStore, daemonId: string | undefined): Transport | undefined {
    if (!daemonId) return undefined;
    if (daemonId === root.daemons.primaryId) return root.cloudOnly ? undefined : root.transport;
    const peer = root.enrolled.get(daemonId);
    return peer?.phase === 'ready' && root.daemons.entryOf(daemonId)?.status === 'connected'
        ? peer.gatedTransport
        : undefined;
}

/** The machine a device is on that account; none for a device reached another way. */
export function machineIdOn(connectionId: string, daemonId: string): string | undefined {
    const route = parseEnrolledDaemonId(daemonId);
    return route?.connectionId === connectionId ? route.machineId : undefined;
}

/** Connects to a device that is not connected. Settles when that is over, rejecting for one that nothing leads to. */
export async function openDevice(root: RootStore, daemonId: string): Promise<void> {
    const route = parseEnrolledDaemonId(daemonId);
    if (!route) throw new Error(m.desktop_settings_device_unavailable());
    const backendId = root.backends?.connectionOf(route.connectionId)?.backendId;
    await root.openEnrolledDaemon({ ...route, ...(backendId && { backendId }) });
}

/** What the window knows of a device that is not connected and is not being opened. */
export function deviceFailure(root: RootStore, daemonId: string): string | undefined {
    const route = parseEnrolledDaemonId(daemonId);
    if (!route) return m.desktop_settings_device_unavailable();
    const machine = root.backends?.directories
        .get(route.connectionId)
        ?.machines.find(({ id }) => id === route.machineId);
    if (machine?.accountEnabled === false) return m.desktop_settings_device_account_disabled();
    if (machine?.workspace?.access === 'none')
        return machine.controllerRequired
            ? m.desktop_settings_device_confirm_client()
            : m.desktop_settings_device_owner_only();
    const peer = root.enrolled.get(daemonId);
    const entry = root.daemons.entryOf(daemonId);
    const error = (peer?.phase === 'unreachable' && peer.loadError) || entry?.error;
    if (peer?.phase === 'unreachable' || (entry && entry.status !== 'connecting' && entry.status !== 'connected'))
        return error || m.desktop_conversation_device_offline({ name: root.daemonLabel(daemonId) });
    return undefined;
}

/**
 * Opens the device and says how far that is. It never answers with another device than the one asked for. Call it from an observer component.
 * With no `daemonId` nothing is chosen yet, and nothing is opened.
 */
export function useDevice(root: RootStore, daemonId: string | undefined): DeviceConnection {
    const [attempt, setAttempt] = useState<{ daemonId: string; isOver: boolean; error?: string }>();
    const [retries, setRetries] = useState(0);
    const retry = () => setRetries(count => count + 1);

    const transport = connectedTransport(root, daemonId);
    const isReady = transport !== undefined;
    const route = daemonId ? parseEnrolledDaemonId(daemonId) : undefined;
    const isOnline = root.backends?.directories
        .get(route?.connectionId ?? '')
        ?.machines.find(({ id }) => id === route?.machineId)?.online;
    const isPaused = root.remoteDevicesPaused;

    useEffect(() => {
        if (!daemonId || !route || isReady) return;
        let active = true;
        const settle = (error?: string) => {
            if (active) setAttempt({ daemonId, isOver: true, error });
        };
        setAttempt({ daemonId, isOver: false });
        void openDevice(root, daemonId).then(
            () => settle(),
            (error: unknown) => settle(displayError(error))
        );
        return () => {
            active = false;
        };
    }, [root, daemonId, isReady, isOnline, isPaused, retries]);

    if (!daemonId) return { status: 'none', retry };
    if (transport) return { status: 'ready', transport, retry };
    const current = attempt?.daemonId === daemonId ? attempt : undefined;
    const error = !route || current?.isOver ? (deviceFailure(root, daemonId) ?? current?.error) : undefined;
    return error === undefined ? { status: 'connecting', retry } : { status: 'failed', error, retry };
}
