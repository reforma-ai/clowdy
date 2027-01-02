import { assertMachineOwner, LOCAL_OWNER_ACTOR } from '../actor';
import { notFound } from '../errors';

import type { AsyncHandlers } from './context';

export const automationAsyncHandlers: Pick<AsyncHandlers, 'automation.cancel' | 'automation.retry'> = {
    'automation.cancel': async (services, command) => {
        const actor = services.actor ?? LOCAL_OWNER_ACTOR;
        assertMachineOwner(actor, 'Only the machine owner can cancel automation runs');
        const existing = services.automations.getRun(command.runId, actor);
        if (!existing) throw notFound('Automation run', command.runId);
        const run = await services.automations.cancel(command.runId, command.reason ?? 'Cancelled');
        return () => ({ run });
    },
    'automation.retry': async (services, command) => {
        const actor = services.actor ?? LOCAL_OWNER_ACTOR;
        assertMachineOwner(actor, 'Only the machine owner can retry automation runs');
        const existing = services.automations.getRun(command.runId, actor);
        if (!existing) throw notFound('Automation run', command.runId);
        const run = await services.automations.retry(command.runId);
        return () => ({ run });
    },
};
