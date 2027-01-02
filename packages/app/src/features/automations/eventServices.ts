import { useEffect } from 'react';

import type {
    AutomationEventTrigger,
    AutomationTrigger,
    IntegrationConnection,
    IntegrationsList,
    IntegrationTrigger,
} from '@clowdy/protocol';
import type { AutomationsStore } from './AutomationsStore';

/** The connection a document names: by its ID first, then by its name without regard to case. */
export const connectionOf = (list: IntegrationsList | undefined, named: string): IntegrationConnection | undefined =>
    list?.connections.find(({ id }) => id === named) ??
    list?.connections.find(({ name }) => name.trim().toLowerCase() === named.trim().toLowerCase());

/** What the module of the service says about the event of a start. */
export function describedBy(
    list: IntegrationsList | undefined,
    { connection, on }: Pick<AutomationEventTrigger, 'connection' | 'on'>
): IntegrationTrigger | undefined {
    const service = connectionOf(list, connection)?.service;
    return list?.services.find(({ id }) => id === service)?.triggers.find(({ id }) => id === on);
}

/** The connected services of the Organization, read while something on the page is about them. */
export function useServices(store: AutomationsStore | undefined, isNeeded: boolean): IntegrationsList | undefined {
    useEffect(() => {
        if (isNeeded) void store?.readServices();
    }, [store, isNeeded, store?.teamId]);
    return store?.services;
}

export const hasEvents = (triggers: readonly AutomationTrigger[]): boolean =>
    triggers.some(({ type }) => type === 'event');
