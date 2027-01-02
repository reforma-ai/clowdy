import { MAX_AUTOMATION_ANSWER_TEXT, MAX_AUTOMATION_QUESTIONS } from '@clowdy/protocol';
import { z } from 'zod';

import { type AutomationNeed, askerOf } from '../../automations/caller';
import { BackendError } from '../../errors';
import { idempotencyKeySchema } from '../../idempotency';
import {
    decodeSegment,
    emptyBodySchema,
    executionHeaders,
    parseJson,
    readJson,
    safeNonNegativeInt,
    safePositiveInt,
} from '../validation';

import type { Server } from 'bun';
import type { AutomationAsker } from '../../automations/caller';
import type { BackendMachines } from '../../machines';
import type { WorkerSocketData } from '../workerHub';
import type { BackendRouteServices, RouteContext, RouteEntry } from './types';

const key = { idempotencyKey: idempotencyKeySchema.optional() };
const idSchema = z.string().min(1).max(200);
/** The document itself is checked by its one validator, which says everything that is wrong with it. */
const document$ = z.record(z.string(), z.unknown());

const createSchema = z.strictObject({ document: document$, ...key });
const saveSchema = z.union([
    z.strictObject({ document: document$, baseVersion: safePositiveInt, ...key }),
    z.strictObject({ fromVersion: safePositiveInt, baseVersion: safePositiveInt, ...key }),
]);
const checkSchema = z.strictObject({ document: z.unknown(), automation: idSchema.optional() });
const verifySchema = z.strictObject({ version: safePositiveInt });
const enabledSchema = z.strictObject({ enabled: z.boolean() });
const onceSchema = z.strictObject(key);
const startSchema = z.strictObject({ task: idSchema.optional(), ...key });
const answerText$ = z.string().max(MAX_AUTOMATION_ANSWER_TEXT);
const answerSchema = z.strictObject({
    questionId: idSchema,
    answers: z
        .record(idSchema, answerText$)
        .refine(answers => Object.keys(answers).length <= MAX_AUTOMATION_QUESTIONS, 'Too many answers'),
    note: answerText$.optional(),
    ...key,
});

const number$ = z
    .string()
    .regex(/^\d{1,15}$/)
    .transform(Number);
const limit$ = number$.pipe(z.number().int().min(1).max(100)).default(50);
const versionsQuery = z.strictObject({ before: number$.optional(), limit: limit$ });
const changesQuery = z.strictObject({ from: number$, to: number$ });
const runsQuery = z.strictObject({
    automation: idSchema.optional(),
    task: idSchema.optional(),
    filter: z.enum(['active', 'waiting', 'finished', 'failed']).optional(),
    cursor: z
        .string()
        .regex(/^\d{1,15}$/)
        .optional(),
    limit: limit$,
});

const SPACE = '^/v1/spaces/([^/]+)';
const AUTOMATION = `${SPACE}/automations/([^/]+)`;
const RUN = `${SPACE}/automation-runs/([^/]+)`;
const at = (path: string) => new RegExp(`${path}$`);
const query = <Schema extends z.ZodType>(context: RouteContext, schema: Schema) =>
    parseJson(Object.fromEntries(context.query), schema);

/** `AutomationStoreRoutes` of the protocol. Retry waits for a device, so it is not here: see `handleAutomationRetry`. */
export function automationRoutes({
    store,
    idempotency,
    automationStore: automations,
    automationRuns: runs,
    automationWaiting: waiting,
}: BackendRouteServices): RouteEntry[] {
    const who = ({ tx, actor, machines, params, execution }: RouteContext, need: AutomationNeed) =>
        askerOf(tx, store, machines, actor, params[0]!, execution, need);

    /** A change that a client may send again after a lost answer. Who asks is decided first, also for a stored answer. */
    const once = async <T>(
        context: RouteContext,
        need: AutomationNeed,
        body: { idempotencyKey?: string },
        route: string,
        work: (asker: AutomationAsker) => Promise<T>
    ): Promise<T> => {
        const asker = await who(context, need);
        const { idempotencyKey: inBody, ...payload } = body;
        return idempotency.run(context.tx, {
            scope: `space:${context.params[0]}`,
            actor: context.actor,
            key: idempotency.resolveKey(context.idempotencyKey, inBody),
            route: `${route} ${context.params.join(' ')}`,
            payload,
            work: () => work(asker),
        });
    };

    return [
        [
            'GET',
            at(`${SPACE}/automations/revision`),
            async context => {
                await who(context, 'read');
                return runs.revision(context.tx, context.params[0]!);
            },
        ],
        [
            'POST',
            at(`${SPACE}/automations/check`),
            async context => {
                await who(context, 'change');
                const body = parseJson(context.body, checkSchema);
                return automations.check(context.tx, context.params[0]!, body.document, body.automation);
            },
        ],
        [
            'GET',
            at(`${SPACE}/automations`),
            async context => {
                await who(context, 'read');
                return automations.list(context.tx, context.params[0]!);
            },
        ],
        [
            'POST',
            at(`${SPACE}/automations`),
            context => {
                const body = parseJson(context.body, createSchema);
                return once(context, 'change', body, 'POST automations', asker =>
                    automations.create(context.tx, asker, context.params[0]!, body.document)
                );
            },
        ],
        [
            'GET',
            at(AUTOMATION),
            async context => {
                await who(context, 'read');
                return automations.detail(context.tx, context.params[0]!, context.params[1]!);
            },
        ],
        [
            'PUT',
            at(AUTOMATION),
            context => {
                const body = parseJson(context.body, saveSchema);
                const { idempotencyKey: _, ...save } = body;
                return once(context, 'change', body, 'PUT automation', asker =>
                    automations.save(
                        context.tx,
                        asker,
                        context.params[0]!,
                        context.params[1]!,
                        save as Parameters<typeof automations.save>[4]
                    )
                );
            },
        ],
        [
            'DELETE',
            at(AUTOMATION),
            async context =>
                automations.remove(context.tx, await who(context, 'change'), context.params[0]!, context.params[1]!),
        ],
        [
            'GET',
            at(`${AUTOMATION}/versions`),
            async context => {
                await who(context, 'read');
                return automations.versions(
                    context.tx,
                    context.params[0]!,
                    context.params[1]!,
                    query(context, versionsQuery)
                );
            },
        ],
        [
            'GET',
            at(`${AUTOMATION}/versions/(\\d{1,15})`),
            async context => {
                await who(context, 'read');
                return automations.version(
                    context.tx,
                    context.params[0]!,
                    context.params[1]!,
                    Number(context.params[2])
                );
            },
        ],
        [
            'GET',
            at(`${AUTOMATION}/changes`),
            async context => {
                await who(context, 'read');
                const { from, to } = query(context, changesQuery);
                return automations.changes(context.tx, context.params[0]!, context.params[1]!, from, to);
            },
        ],
        [
            'POST',
            at(`${AUTOMATION}/verify`),
            async context => {
                const asker = await who(context, 'confirm');
                const { version } = parseJson(context.body, verifySchema);
                return automations.verify(context.tx, asker, context.params[0]!, context.params[1]!, version);
            },
        ],
        [
            'PUT',
            at(`${AUTOMATION}/enabled`),
            async context => {
                await who(context, 'change');
                const { enabled } = parseJson(context.body, enabledSchema);
                return automations.enable(context.tx, context.params[0]!, context.params[1]!, enabled);
            },
        ],
        [
            'POST',
            at(`${AUTOMATION}/runs`),
            context => {
                const body = parseJson(context.body, startSchema);
                return once(context, 'run', body, 'POST runs', ({ author, agent }) =>
                    runs.start(context.tx, author, context.params[0]!, context.params[1]!, { task: body.task, agent })
                );
            },
        ],
        [
            'GET',
            at(`${SPACE}/automation-runs`),
            async context => {
                await who(context, 'read');
                return runs.list(context.tx, context.params[0]!, query(context, runsQuery));
            },
        ],
        [
            'GET',
            at(RUN),
            async context => {
                await who(context, 'read');
                return runs.detail(context.tx, context.params[0]!, context.params[1]!);
            },
        ],
        [
            'POST',
            at(`${RUN}/cancel`),
            async context => {
                parseJson(context.body, emptyBodySchema);
                const { author } = await who(context, 'run');
                return runs.cancel(context.tx, author, context.params[0]!, context.params[1]!);
            },
        ],
        [
            'POST',
            at(`${RUN}/answer`),
            context => {
                const body = parseJson(context.body, answerSchema);
                const { idempotencyKey: _, ...answer } = body;
                return once(context, 'answer', body, 'POST answer', ({ author }) =>
                    runs.answer(context.tx, author, context.params[0]!, context.params[1]!, answer)
                );
            },
        ],
        ['GET', /^\/v1\/automations\/waiting$/, context => waiting.list(context.tx, personOf(context))],
        ['GET', /^\/v1\/automations\/waiting\/revision$/, context => waiting.revision(context.tx, personOf(context))],
        [
            'POST',
            /^\/v1\/automations\/waiting\/([^/]+)\/dismiss$/,
            context => {
                parseJson(context.body, emptyBodySchema);
                return waiting.dismiss(context.tx, personOf(context), context.params[0]!);
            },
        ],
        [
            'POST',
            at(`${RUN}/again`),
            context =>
                once(context, 'run', parseJson(context.body, onceSchema), 'POST again', ({ author, agent }) =>
                    runs.again(context.tx, author, context.params[0]!, context.params[1]!, agent)
                ),
        ],
    ];
}

/** The list is the person's own, so no device or agent reads or changes it. */
function personOf({ actor }: RouteContext): string {
    if (actor.kind !== 'client') throw new BackendError('forbidden', 'Only a person has such a list, in the app');
    return actor.userId;
}

const RETRY_ROUTE = at(`${RUN}/retry`);

/** Waits for the device between two transactions, so it is served outside the one the other routes run in. */
export async function handleAutomationRetry(
    { store, idempotency, automationRunner }: BackendRouteServices,
    request: Request,
    server: Server<WorkerSocketData>,
    url: URL,
    token: string,
    machines: BackendMachines
): Promise<Response | undefined> {
    const match = request.method === 'POST' ? RETRY_ROUTE.exec(url.pathname) : null;
    if (!match) return undefined;
    server.timeout(request, 120);
    const spaceId = decodeSegment(match[1]!);
    const { idempotencyKey } = parseJson(await readJson(request), onceSchema);
    const inHeader = request.headers.get('idempotency-key') ?? undefined;
    return Response.json(
        await automationRunner.retry(
            async tx =>
                askerOf(
                    tx,
                    store,
                    machines,
                    await store.authenticate(tx, token),
                    spaceId,
                    executionHeaders(request),
                    'run'
                ),
            spaceId,
            decodeSegment(match[2]!),
            idempotency.resolveKey(inHeader, idempotencyKey)
        )
    );
}
