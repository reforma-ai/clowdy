import { useEffect, useState } from 'react';

import { isUnknownRequest } from '../../../daemon/transport';
import { useRootStore } from '../../../stores';
import { isConnected, membershipOn } from '../../backends/backendsView';
import { connectedTransport, deviceChoices, deviceFailure, openDevice } from '../../backends/useDevice';

import type { AccountUsage, UsageStatistics } from '@clowdy/protocol';
import type { DeviceChoice } from '../../backends/useDevice';

/** What a device answered. Without `usage` it could not be read. */
interface Answer {
    usage?: UsageStatistics;
    /** The Clowdy of the device is from before the request. */
    isOutdated?: boolean;
}

export interface DeviceUsage extends Answer {
    device: DeviceChoice;
}

/** The totals a backend has of a device that did not answer itself. */
export type KeptUsage = AccountUsage['sources'][number] & {
    backendId: string;
    /** Absent for a device that is no longer in the account. */
    name?: string;
};

/** How often an open page reads again. Agents go on working, and the day changes. */
const REFRESH_MS = 5 * 60_000;

/** Whether an account keeps the totals of its devices on its backend. */
export interface UsageKeeping {
    connectionId: string;
    /** The name of the backend. */
    name: string;
    sync: boolean;
}

/**
 * The usage of every device of the user. Those that are online answer themselves, each counted as soon as it does, so a slow one holds up nobody, and a device that is not
 * connected is opened first. The backends the user is signed in to stand in for the others. An answer has everything that was counted, and the page adds up the days it shows. Call it from an
 * observer component.
 */
export function useUsage() {
    const root = useRootStore();
    const { devices } = deviceChoices(root);
    const connected = devices.filter(({ daemonId }) => connectedTransport(root, daemonId));
    const closed = devices.filter(({ daemonId }) => !connectedTransport(root, daemonId));
    const accounts = (root.backends?.connections ?? []).flatMap(connection => {
        const { id, name, backendId, user } = connection;
        return isConnected(connection) && backendId && user
            ? { key: `${backendId}:${user.id}`, connectionId: id, name, backendId }
            : [];
    });
    const [byDevice, setByDevice] = useState<ReadonlyMap<string, Answer>>(new Map());
    /** What the backends keep for the accounts of the user. Nothing for one that cannot say. */
    const [byAccount, setByAccount] = useState<ReadonlyMap<string, AccountUsage | undefined>>(new Map());
    /** The devices whose opening is over, and whether it was refused. */
    const [opened, setOpened] = useState<ReadonlyMap<string, { isRefused: boolean }>>(new Map());
    const [attempt, setAttempt] = useState(0);
    const [accountAttempt, setAccountAttempt] = useState(0);
    const [refreshes, setRefreshes] = useState(0);
    const connectedKey = connected.map(({ daemonId }) => daemonId).join('\n');
    const accountsKey = accounts.map(({ key, connectionId }) => `${connectionId}\t${key}`).join('\n');
    const closedKey = closed.map(({ daemonId }) => daemonId).join('\n');

    useEffect(() => {
        let active = true;
        const answer = (daemonId: string, next: Answer) => {
            if (!active) return;
            // What was read before still counts when a later read fails.
            setByDevice(now => (next.usage || !now.get(daemonId)?.usage ? new Map([...now, [daemonId, next]]) : now));
        };
        for (const daemonId of connectedKey.split('\n')) {
            const transport = connectedTransport(root, daemonId);
            void transport?.getUsage().then(
                usage => answer(daemonId, { usage }),
                (error: unknown) => answer(daemonId, { isOutdated: isUnknownRequest(error) })
            );
        }
        return () => {
            active = false;
        };
    }, [root, connectedKey, attempt, refreshes]);

    useEffect(() => {
        let active = true;
        const answer = (key: string, usage?: AccountUsage) => {
            if (active) setByAccount(now => new Map([...now, [key, usage ?? now.get(key)]]));
        };
        for (const account of accountsKey ? accountsKey.split('\n') : []) {
            const [connectionId, key] = account.split('\t') as [string, string];
            void root.backends!.request<AccountUsage>(connectionId, 'GET', '/v1/usage/counts').then(
                usage => answer(key, usage),
                // Out of reach, or from before it kept usage: the devices that answer are counted all the same.
                () => answer(key)
            );
        }
        return () => {
            active = false;
        };
    }, [root, accountsKey, attempt, accountAttempt, refreshes]);

    useEffect(() => {
        const refresh = () => setRefreshes(count => count + 1);
        const timer = setInterval(() => document.visibilityState === 'visible' && refresh(), REFRESH_MS);
        window.addEventListener('focus', refresh);
        return () => {
            clearInterval(timer);
            window.removeEventListener('focus', refresh);
        };
    }, []);

    useEffect(() => {
        let active = true;
        setOpened(new Map());
        for (const daemonId of closedKey ? closedKey.split('\n') : []) {
            const settle = (isRefused: boolean) => {
                if (active) setOpened(now => new Map([...now, [daemonId, { isRefused }]]));
            };
            void openDevice(root, daemonId).then(
                () => settle(false),
                () => settle(true)
            );
        }
        return () => {
            active = false;
        };
    }, [root, closedKey, attempt]);

    const pending = connected.filter(({ daemonId }) => !byDevice.has(daemonId));
    const isAccountPending = accounts.some(({ key }) => !byAccount.has(key));
    const isUnreachable = ({ daemonId }: DeviceChoice) => {
        const over = opened.get(daemonId);
        // An opening can be over while the device is still connecting.
        return over !== undefined && (over.isRefused || deviceFailure(root, daemonId) !== undefined);
    };
    const read = connected.flatMap((device): DeviceUsage[] => {
        const answer = byDevice.get(device.daemonId);
        return answer ? [{ device, ...answer }] : [];
    });
    // One device can be on several backends, and is counted once.
    const counted = new Set(read.map(({ usage }) => usage?.sourceId));
    const kept: KeptUsage[] = [];
    for (const { key, connectionId, backendId } of accounts) {
        const machines = root.backends?.directories.get(connectionId)?.machines;
        for (const source of byAccount.get(key)?.sources ?? []) {
            if (counted.has(source.sourceId)) continue;
            counted.add(source.sourceId);
            kept.push({ ...source, backendId, name: machines?.find(({ id }) => id === source.machineId)?.name });
        }
    }
    const keptDevices = new Set(
        kept.map(({ backendId, machineId }) => root.deviceIdentityKey(backendId, machineId) ?? machineId)
    );
    const memberships = root.backends?.worker.memberships ?? [];
    /** Whether the totals a backend has of the device are counted. */
    const isCovered = ({ connectionId, machineId }: DeviceChoice) => {
        if (!connectionId) return memberships.some(membership => keptDevices.has(membership.machineId));
        const key = root.deviceIdentityKey(root.backends?.connectionOf(connectionId)?.backendId, machineId);
        return key !== undefined && keptDevices.has(key);
    };

    return {
        devices: read.filter(({ usage, device }) => usage || !isCovered(device)),
        kept,
        isLoading: pending.length > 0 || isAccountPending || closed.some(device => !isUnreachable(device)),
        waiting: [...pending, ...closed.filter(device => !isUnreachable(device))].filter(device => !isCovered(device)),
        unreachable: closed.filter(isUnreachable).filter(device => !isCovered(device)),
        /** The choice of each account whose backend can keep the usage. */
        keeping: accounts.flatMap(({ key, connectionId, name }): UsageKeeping[] => {
            const usage = byAccount.get(key);
            return usage ? [{ connectionId, name, sync: usage.sync }] : [];
        }),
        setSync: async (connectionId: string, sync: boolean) => {
            await root.backends!.request(connectionId, 'PATCH', '/v1/usage', { sync });
            const key = accounts.find(account => account.connectionId === connectionId)?.key;
            if (key) setByAccount(now => new Map([...now, [key, { sync, sources: [] }]]));
            // A read that was on its way does not know of the choice.
            setAccountAttempt(count => count + 1);
        },
        retry: () => {
            setByDevice(new Map());
            setByAccount(new Map());
            setAttempt(count => count + 1);
        },
    };
}
