import { MAX_INTEGRATION_REPLY_TEXT } from '@clowdy/protocol';
import { z } from 'zod';

import { askerOf } from '../../automations/caller';
import { emptyBodySchema, parseJson } from '../validation';
import { AfterBackendCommit, type BackendRouteServices, type RouteContext, type RouteEntry } from './types';

const word$ = z.string().min(1).max(100);
const connectSchema = z.strictObject({
    service: word$,
    name: z.string().max(200).optional(),
    fields: z.record(word$, z.string()),
});
const findQuery = z.strictObject({ for: word$, text: z.string().max(200).default('') });
const replySchema = z.strictObject({ text: z.string().max(MAX_INTEGRATION_REPLY_TEXT * 2) });

const ALL = '^/v1/organizations/([^/]+)/integrations';
const ONE = `${ALL}/([^/]+)`;
const at = (path: string) => new RegExp(`${path}$`);

/** `IntegrationRoutes` of the protocol, without the address for events: see `IntegrationEvents`. */
export function integrationRoutes({
    store,
    integrations,
    automationRuns,
    automationReplies,
}: BackendRouteServices): RouteEntry[] {
    const team = ({ tx, actor, params }: RouteContext) => [tx, actor, params[0]!] as const;
    return [
        ['GET', at(ALL), context => integrations.list(...team(context), context.origin)],
        [
            'POST',
            at(ALL),
            async context => {
                const body = parseJson(context.body, connectSchema);
                const again = (tx: RouteContext['tx']) => store.authenticate(tx, context.token);
                return new AfterBackendCommit(
                    await integrations.connect(...team(context), body, context.origin, again)
                );
            },
        ],
        [
            'POST',
            at(`${ONE}/check`),
            async context => {
                parseJson(context.body, emptyBodySchema);
                return new AfterBackendCommit(await integrations.check(...team(context), context.params[1]!));
            },
        ],
        [
            'GET',
            at(`${ONE}/find`),
            async context => {
                const { for: what, text } = parseJson(Object.fromEntries(context.query), findQuery);
                return new AfterBackendCommit(
                    await integrations.find(...team(context), context.params[1]!, what, text)
                );
            },
        ],
        [
            'DELETE',
            at(ONE),
            async context =>
                new AfterBackendCommit(await integrations.disconnect(...team(context), context.params[1]!)),
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/automation-runs\/([^/]+)\/reply$/,
            async ({ tx, actor, machines, params, body, execution }) => {
                const { text } = parseJson(body, replySchema);
                await askerOf(tx, store, machines, actor, params[0]!, execution, 'read');
                const run = await automationRuns.require(tx, params[0]!, params[1]!);
                const posted = await automationReplies.post(tx, actor, run, text, execution);
                return typeof posted === 'function' ? new AfterBackendCommit(posted) : posted;
            },
        ],
    ];
}
