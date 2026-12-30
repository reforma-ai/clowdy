import { useEffect, useState } from 'react';

import { CLOUD_BACKEND_CONNECTION_ID } from '../../../bridge/backends';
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

/** The totals Clowdy Cloud has of a device that did not answer itself. */
export type CloudUsage = AccountUsage['sources'][number] & {
    /** Absent for a device that is no longer in the account. */
    name?: string;
};

interface PeriodAnswers {
    period: UsagePeriod;
    byDevice: ReadonlyMap<string, Answer>;
    /** What Clowdy Cloud answered for the account, `usage` being absent when it does not keep any. */
    cloud?: { account: string; usage?: AccountUsage };
}

/**
 * The usage of every device of the user. Those that are online answer themselves, each counted as soon as it does, so a slow one holds up nobody, and a device that is not
 * connected is opened first. Clowdy Cloud stands in for the others. Until something of a newly chosen period arrived, the answers are still those of the period before. Call
 * it from an observer component.
 */
export function useUsage(period: UsagePeriod) {
    const root = useRootStore();
    const { devices } = deviceChoices(root);
    const connected = devices.filter(({ daemonId }) => connectedTransport(root, daemonId));
    const closed = devices.filter(({ daemonId }) => !connectedTransport(root, daemonId));
    const connection = root.backends?.connectionOf(CLOUD_BACKEND_CONNECTION_ID);
    const account =
        connection && isConnected(connection) && connection.user
            ? `${connection.backendId}:${connection.user.id}`
            : undefined;
    const [current, setCurrent] = useState<PeriodAnswers>();
    const [previous, setPrevious] = useState<PeriodAnswers>();
    /** The devices whose opening is over, and whether it was refused. */
    const [opened, setOpened] = useState<ReadonlyMap<string, { isRefused: boolean }>>(new Map());
    const [attempt, setAttempt] = useState(0);
    const [cloudAttempt, setCloudAttempt] = useState(0);
    const connectedKey = connected.map(({ daemonId }) => daemonId).join('\n');
    const closedKey = closed.map(({ daemonId }) => daemonId).join('\n');

    const change = (update: (answers: PeriodAnswers) => PeriodAnswers) =>
        setCurrent(now => update(now && now.period === period ? now : { period, byDevice: new Map() }));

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
        if (!account) return;
        let active = true;
        const answer = (usage?: AccountUsage) => {
            if (!active) return;
            change(now => ({
                ...now,
                cloud: { account, usage: usage ?? (now.cloud?.account === account ? now.cloud.usage : undefined) },
            }));
            if (usage?.sources.length) setPrevious(undefined);
        };
        const { days, timeZone } = queryOf(period);
        const query = new URLSearchParams({ ...(days && { days: String(days) }), timeZone });
        void root.backends!.request<AccountUsage>(CLOUD_BACKEND_CONNECTION_ID, 'GET', `/v1/usage?${query}`).then(
            answer,
            // Out of reach, or from before it kept usage: the devices that answer are counted all the same.
            () => answer()
        );
        return () => {
            active = false;
        };
    }, [root, account, period, attempt, cloudAttempt]);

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

    const cloudOf = (answers?: PeriodAnswers) => (answers?.cloud?.account === account ? answers?.cloud : undefined);
    const answers: PeriodAnswers = current && current.period === period ? current : { period, byDevice: new Map() };
    const pending = connected.filter(({ daemonId }) => !answers.byDevice.has(daemonId));
    const isCloudPending = account !== undefined && !cloudOf(answers);
    const isUnreachable = ({ daemonId }: DeviceChoice) => {
        const over = opened.get(daemonId);
        // An opening can be over while the device is still connecting.
        return over !== undefined && (over.isRefused || deviceFailure(root, daemonId) !== undefined);
    };
    const hasUsage =
        [...answers.byDevice.values()].some(({ usage }) => usage) || Boolean(cloudOf(answers)?.usage?.sources.length);
    const isPrevious = !hasUsage && (pending.length > 0 || isCloudPending) && previous !== undefined;
    const shown = isPrevious ? previous : answers;

    const read = connected.flatMap((device): DeviceUsage[] => {
        const answer = shown.byDevice.get(device.daemonId);
        return answer ? [{ device, ...answer }] : [];
    });
    const answered = new Set(read.map(({ usage }) => usage?.sourceId));
    const machines = root.backends?.directories.get(CLOUD_BACKEND_CONNECTION_ID)?.machines;
    const cloud = (cloudOf(shown)?.usage?.sources ?? [])
        .filter(({ sourceId }) => !answered.has(sourceId))
        .map((source): CloudUsage => ({ ...source, name: machines?.find(({ id }) => id === source.machineId)?.name }));
    const inCloud = new Set(
        cloud.map(({ machineId }) => root.deviceIdentityKey(connection?.backendId, machineId) ?? machineId)
    );
    /** Whether the cloud's totals of the device are counted. A device can be reached another way than through the cloud. */
    const isCovered = ({ connectionId, machineId }: DeviceChoice) => {
        const key = connectionId
            ? root.deviceIdentityKey(root.backends?.connectionOf(connectionId)?.backendId, machineId)
            : membershipOn(root.backends?.worker.memberships ?? [], connection?.backendId ?? null)?.machineId;
        return key !== undefined && inCloud.has(key);
    };

    return {
        /** The period the answers are of. */
        period: shown.period,
        isPrevious,
        devices: read.filter(({ usage, device }) => usage || !isCovered(device)),
        cloud,
        isLoading: pending.length > 0 || isCloudPending || closed.some(device => !isUnreachable(device)),
        waiting: [...pending, ...closed.filter(device => !isUnreachable(device))].filter(device => !isCovered(device)),
        unreachable: closed.filter(isUnreachable).filter(device => !isCovered(device)),
        /** Whether the account keeps the usage in Clowdy Cloud. Unknown while that cannot be read. */
        sync: cloudOf(shown)?.usage?.sync,
        setSync: async (sync: boolean) => {
            await root.backends!.request(CLOUD_BACKEND_CONNECTION_ID, 'PATCH', '/v1/usage', { sync });
            // The period can be another one by now.
            if (account) setCurrent(now => now && { ...now, cloud: { account, usage: { sync, sources: [] } } });
            setPrevious(undefined);
            // A read that was on its way does not know of the choice.
            setCloudAttempt(count => count + 1);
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
