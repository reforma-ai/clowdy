import { z } from 'zod';

import { BackendError } from '../../errors';
import { decodeSegment, executionHeaders, parseJson } from '../validation';

import type { BackendPrincipal } from '@clowdy/protocol';
import type { Server } from 'bun';
import type { BackendMachines } from '../../machines';
import type { WorkerSocketData } from '../workerHub';
import type { BackendRouteServices } from './types';

/** The daemon's routes as the Automations account sees them in one Space, for a person with access to the Space. */
export const AUTOMATION_TUNNEL_ROUTE = /^\/v1\/machines\/([^/]+)\/spaces\/([^/]+)\/automations\/daemon\/v1\/(.+)$/;
/** Whether the devices of an Organization are ready for automations: asked for the Organization, or for a Space of it. */
const DEVICES_ROUTE = /^\/v1\/(organizations|spaces)\/([^/]+)\/automation-devices$/;

const devicesQuerySchema = z.strictObject({
    spaceId: z.string().min(1).max(200).optional(),
    machineId: z.string().min(1).max(200).optional(),
    folder: z.string().max(200).optional(),
    agents: z.string().min(1).max(1300).optional(),
});

/** Both ask a device and may wait for it, so they are served outside the transaction the other routes run in. */
export async function handleAutomationDevices(
    services: BackendRouteServices,
    request: Request,
    server: Server<WorkerSocketData>,
    url: URL,
    token: string,
    actor: BackendPrincipal,
    machines: BackendMachines
): Promise<Response | undefined> {
    const tunneled = AUTOMATION_TUNNEL_ROUTE.exec(url.pathname);
    if (tunneled) {
        if (actor.kind !== 'client')
            throw new BackendError('forbidden', 'Only a signed-in user can open automation chats');
        if (!['GET', 'POST', 'PUT', 'DELETE'].includes(request.method) || request.headers.has('upgrade'))
            throw new BackendError('invalid');
        return services.tunnel.request(
            { spaceId: decodeSegment(tunneled[2]!), token },
            decodeSegment(tunneled[1]!),
            request,
            tunneled[3]!,
            url.search,
            idle => server.timeout(request, idle),
            false,
            machines
        );
    }
    const listed = DEVICES_ROUTE.exec(url.pathname);
    if (!listed || request.method !== 'GET') return undefined;
    server.timeout(request, 160);
    const { agents, ...query } = parseJson(Object.fromEntries(url.searchParams), devicesQuerySchema);
    const named = agents?.split(',').filter(Boolean);
    if (named && (named.length === 0 || named.length > 20 || named.some(id => id.length > 64)))
        throw new BackendError('invalid', 'Name up to 20 agents');
    const id = decodeSegment(listed[2]!);
    return Response.json(
        await services.automationDevices.devicesFor(
            () => services.store.db.read(tx => services.store.authenticate(tx, token)),
            machines,
            executionHeaders(request),
            {
                ...query,
                ...(listed[1] === 'spaces' ? { spaceId: id } : { teamId: id }),
                ...(named && { agents: [...new Set(named)] }),
            }
        )
    );
}
