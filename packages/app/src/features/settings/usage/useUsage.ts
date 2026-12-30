import { useEffect, useState } from 'react';

import { isUnknownRequest } from '../../../daemon/transport';
import { useRootStore } from '../../../stores';
import { connectedTransport, deviceChoices, deviceFailure, openDevice } from '../../backends/useDevice';

import type { UsageStatistics } from '@clowdy/protocol';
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

interface PeriodAnswers {
    period: UsagePeriod;
    byDevice: ReadonlyMap<string, Answer>;
}

const NOTHING_READ: ReadonlyMap<string, Answer> = new Map();

/**
 * The usage of every device of the user that is online. Each is counted as soon as it answers, so a slow one holds up nobody, and a device that is not connected is opened
 * first. Until something of a newly chosen period arrived, the answers are still those of the period before. Call it from an observer component.
 */
export function useUsage(period: UsagePeriod) {
    const root = useRootStore();
    const { devices } = deviceChoices(root);
    const connected = devices.filter(({ daemonId }) => connectedTransport(root, daemonId));
    const closed = devices.filter(({ daemonId }) => !connectedTransport(root, daemonId));
    const [current, setCurrent] = useState<PeriodAnswers>();
    const [previous, setPrevious] = useState<PeriodAnswers>();
    /** The devices whose opening is over, and whether it was refused. */
    const [opened, setOpened] = useState<ReadonlyMap<string, { isRefused: boolean }>>(new Map());
    const [attempt, setAttempt] = useState(0);
    const connectedKey = connected.map(({ daemonId }) => daemonId).join('\n');
    const closedKey = closed.map(({ daemonId }) => daemonId).join('\n');

    useEffect(() => {
        let active = true;
        const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
        const answer = (daemonId: string, next: Answer) => {
            if (!active) return;
            setCurrent(now => ({
                period,
                byDevice: new Map([...(now && now.period === period ? now.byDevice : []), [daemonId, next]]),
            }));
            if (next.usage) setPrevious(undefined);
        };
        for (const daemonId of connectedKey.split('\n')) {
            const transport = connectedTransport(root, daemonId);
            void transport?.getUsage({ ...(period !== undefined && { days: period }), timeZone }).then(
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

    const answers = current && current.period === period ? current.byDevice : NOTHING_READ;
    const pending = connected.filter(({ daemonId }) => !answers.has(daemonId));
    const isUnreachable = ({ daemonId }: DeviceChoice) => {
        const over = opened.get(daemonId);
        // An opening can be over while the device is still connecting.
        return over !== undefined && (over.isRefused || deviceFailure(root, daemonId) !== undefined);
    };
    const hasUsage = [...answers.values()].some(({ usage }) => usage);
    const isPrevious = !hasUsage && pending.length > 0 && previous !== undefined;
    const shown = isPrevious ? previous : { period, byDevice: answers };

    return {
        /** The period the answers are of. */
        period: shown.period,
        isPrevious,
        devices: connected.flatMap((device): DeviceUsage[] => {
            const answer = shown.byDevice.get(device.daemonId);
            return answer ? [{ device, ...answer }] : [];
        }),
        waiting: [...pending, ...closed.filter(device => !isUnreachable(device))],
        unreachable: closed.filter(isUnreachable),
        /** Call it with the choice of another period: what is on show stays until the next answers. */
        keep: () => {
            if (hasUsage) setPrevious({ period, byDevice: answers });
        },
        retry: () => {
            setCurrent(undefined);
            setAttempt(count => count + 1);
        },
    };
}
