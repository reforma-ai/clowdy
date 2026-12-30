import { useEffect, useState } from 'react';

import { isUnknownRequest } from '../../../daemon/transport';
import { useRootStore } from '../../../stores';
import { isConnected, membershipOn } from '../../backends/backendsView';
import { connectedTransport, deviceChoices, deviceFailure, openDevice } from '../../backends/useDevice';
import { daysOf } from './usageView';

import type { AccountUsage, UsageStatistics } from '@clowdy/protocol';
import type { DeviceChoice } from '../../backends/useDevice';
import type { UsagePeriod } from './usageView';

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

interface PeriodAnswers {
    period: UsagePeriod;
    byDevice: ReadonlyMap<string, Answer>;
    /** What the backends keep for the accounts of the user. Nothing for one that cannot say. */
    byAccount: ReadonlyMap<string, AccountUsage | undefined>;
}

/** Whether an account keeps the totals of its devices on its backend. */
export interface UsageKeeping {
    connectionId: string;
    /** The name of the backend. */
    name: string;
    sync: boolean;
}

/**
 * The usage of every device of the user. Those that are online answer themselves, each counted as soon as it does, so a slow one holds up nobody, and a device that is not
 * connected is opened first. The backends the user is signed in to stand in for the others. Until something of a newly chosen period arrived, the answers are still those of the period before. Call
 * it from an observer component.
 */
export function useUsage(period: UsagePeriod) {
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
    const [current, setCurrent] = useState<PeriodAnswers>();
    const [previous, setPrevious] = useState<PeriodAnswers>();
    /** The devices whose opening is over, and whether it was refused. */
    const [opened, setOpened] = useState<ReadonlyMap<string, { isRefused: boolean }>>(new Map());
    const [attempt, setAttempt] = useState(0);
    const [accountAttempt, setAccountAttempt] = useState(0);
    const connectedKey = connected.map(({ daemonId }) => daemonId).join('\n');
    const accountsKey = accounts.map(({ key, connectionId }) => `${connectionId}\t${key}`).join('\n');
    const closedKey = closed.map(({ daemonId }) => daemonId).join('\n');

    const change = (update: (answers: PeriodAnswers) => PeriodAnswers) =>
        setCurrent(now =>
            update(now && now.period === period ? now : { period, byDevice: new Map(), byAccount: new Map() })
        );

    useEffect(() => {
        let active = true;
        const answer = (daemonId: string, next: Answer) => {
            if (!active) return;
            change(now => ({ ...now, byDevice: new Map([...now.byDevice, [daemonId, next]]) }));
            if (next.usage) setPrevious(undefined);
        };
        for (const daemonId of connectedKey.split('\n')) {
            const transport = connectedTransport(root, daemonId);
            void transport?.getUsage(queryOf(period)).then(
                usage => answer(daemonId, { usage }),
                (error: unknown) => answer(daemonId, { isOutdated: isUnknownRequest(error) })
            );
        }
        return () => {
            active = false;
        };
    }, [root, connectedKey, period, attempt]);

    useEffect(() => {
        let active = true;
        const answer = (key: string, usage?: AccountUsage) => {
            if (!active) return;
            change(now => ({ ...now, byAccount: new Map([...now.byAccount, [key, usage ?? now.byAccount.get(key)]]) }));
            if (usage?.sources.length) setPrevious(undefined);
        };
        const { days, timeZone } = queryOf(period);
        const query = new URLSearchParams({ ...(days && { days: String(days) }), timeZone });
        for (const account of accountsKey ? accountsKey.split('\n') : []) {
            const [connectionId, key] = account.split('\t') as [string, string];
            void root.backends!.request<AccountUsage>(connectionId, 'GET', `/v1/usage?${query}`).then(
                usage => answer(key, usage),
                // Out of reach, or from before it kept usage: the devices that answer are counted all the same.
                () => answer(key)
            );
        }
        return () => {
            active = false;
        };
    }, [root, accountsKey, period, attempt, accountAttempt]);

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

    const answers: PeriodAnswers =
        current && current.period === period ? current : { period, byDevice: new Map(), byAccount: new Map() };
    const pending = connected.filter(({ daemonId }) => !answers.byDevice.has(daemonId));
    const isAccountPending = accounts.some(({ key }) => !answers.byAccount.has(key));
    const isUnreachable = ({ daemonId }: DeviceChoice) => {
        const over = opened.get(daemonId);
        // An opening can be over while the device is still connecting.
        return over !== undefined && (over.isRefused || deviceFailure(root, daemonId) !== undefined);
    };
    const hasUsage =
        [...answers.byDevice.values()].some(({ usage }) => usage) ||
        accounts.some(({ key }) => answers.byAccount.get(key)?.sources.length);
    const isPrevious = !hasUsage && (pending.length > 0 || isAccountPending) && previous !== undefined;
    const shown = isPrevious ? previous : answers;

    const read = connected.flatMap((device): DeviceUsage[] => {
        const answer = shown.byDevice.get(device.daemonId);
        return answer ? [{ device, ...answer }] : [];
    });
    // One device can be on several backends, and is counted once.
    const counted = new Set(read.map(({ usage }) => usage?.sourceId));
    const kept: KeptUsage[] = [];
    for (const { key, connectionId, backendId } of accounts) {
        const machines = root.backends?.directories.get(connectionId)?.machines;
        for (const source of shown.byAccount.get(key)?.sources ?? []) {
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
        /** The period the answers are of. */
        period: shown.period,
        isPrevious,
        devices: read.filter(({ usage, device }) => usage || !isCovered(device)),
        kept,
        isLoading: pending.length > 0 || isAccountPending || closed.some(device => !isUnreachable(device)),
        waiting: [...pending, ...closed.filter(device => !isUnreachable(device))].filter(device => !isCovered(device)),
        unreachable: closed.filter(isUnreachable).filter(device => !isCovered(device)),
        /** The choice of each account whose backend can keep the usage. */
        keeping: accounts.flatMap(({ key, connectionId, name }): UsageKeeping[] => {
            const usage = shown.byAccount.get(key);
            return usage ? [{ connectionId, name, sync: usage.sync }] : [];
        }),
        setSync: async (connectionId: string, sync: boolean) => {
            await root.backends!.request(connectionId, 'PATCH', '/v1/usage', { sync });
            const key = accounts.find(account => account.connectionId === connectionId)?.key;
            // The period can be another one by now.
            if (key)
                setCurrent(
                    now => now && { ...now, byAccount: new Map([...now.byAccount, [key, { sync, sources: [] }]]) }
                );
            setPrevious(undefined);
            // A read that was on its way does not know of the choice.
            setAccountAttempt(count => count + 1);
        },
        /** Call it with the choice of another period: what is on show stays until the next answers. */
        keep: () => {
            if (hasUsage) setPrevious(answers);
        },
        retry: () => {
            setCurrent(undefined);
            setAttempt(count => count + 1);
        },
    };
}

function queryOf(period: UsagePeriod) {
    const days = daysOf(period);
    return { ...(days !== undefined && { days }), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
}
