import { ASSIGNEES_WITH_ROLES } from '@clowdy/protocol';

import { BackendRequestError } from '../backends/backendsStore';

import type {
    AutomationAnswer,
    AutomationAnswerCopy,
    AutomationChange,
    AutomationDetail,
    AutomationDocument,
    AutomationListItem,
    AutomationRefusal,
    AutomationRefusalReason,
    AutomationRunDetail,
    AutomationRunFilter,
    AutomationRunListItem,
    AutomationRunsList,
    AutomationSave,
    AutomationStepLog,
    AutomationStoreRoutes,
    AutomationsRevision,
    AutomationValidationIssue,
    AutomationVersionDetail,
    BackendFolder,
    BackendResolvedSettings,
    BackendTaskBoard,
    BackendTaskLabel,
    TaskAssignee,
} from '@clowdy/protocol';
import type { BackendMethod } from '../../bridge/backends';
import type { Backends } from '../backends/backendsStore';

export type AutomationCheckAnswer = AutomationStoreRoutes['POST /v1/spaces/:space/automations/check']['response'];

/** A refusal of Cloud with what it says for the app, beside the words for people. */
export class AutomationError extends Error {
    readonly reason: AutomationRefusalReason | undefined;
    readonly currentVersion: number | undefined;
    readonly problems: readonly AutomationValidationIssue[];
    /** The answer that was first, when somebody else has answered. */
    readonly answer: AutomationAnswerCopy | undefined;

    constructor(
        message: string,
        /** 0: Cloud did not answer. */
        readonly status: number,
        refusal: Partial<AutomationRefusal> = {}
    ) {
        super(message);
        this.name = 'AutomationError';
        this.reason = refusal.reason;
        this.currentVersion = refusal.currentVersion;
        this.problems = refusal.problems ?? [];
        this.answer = refusal.answer;
    }
}

export function errorOf(error: unknown): AutomationError {
    if (error instanceof AutomationError) return error;
    if (error instanceof BackendRequestError)
        return new AutomationError(error.message, error.status, error.details as Partial<AutomationRefusal>);
    return new AutomationError(error instanceof Error ? error.message : String(error), 0);
}

/** Why Cloud gave nothing. `away`: it did not answer, so what was read before is still shown. */
export type AutomationsFailure = { kind: 'away' | 'no_access' | 'other'; message: string };

export function failureOf(error: unknown): AutomationsFailure {
    const { status = 0, message = String(error) } = error as Partial<AutomationError>;
    if (status === 0 || status >= 500) return { kind: 'away', message };
    return { kind: status === 403 || status === 404 ? 'no_access' : 'other', message };
}

const id = encodeURIComponent;

/** Every request of the Automations section: Cloud's routes of one Space, and the way through Cloud to the device of a run. */
export class AutomationsApi {
    constructor(
        private readonly backends: Pick<Backends, 'request' | 'readBinary'>,
        private readonly connectionId: string,
        readonly spaceId: string
    ) {}

    revision = (): Promise<AutomationsRevision> => this.#space('GET', 'automations/revision');

    list = async (): Promise<AutomationListItem[]> =>
        (await this.#space<{ automations: AutomationListItem[] }>('GET', 'automations')).automations;

    read = (automationId: string): Promise<AutomationDetail> => this.#space('GET', `automations/${id(automationId)}`);

    readVersion = (automationId: string, version: number): Promise<AutomationVersionDetail> =>
        this.#space('GET', `automations/${id(automationId)}/versions/${version}`);

    /** What is different between two versions, as the list of changes says it. */
    changes = async (automationId: string, from: number, to: number): Promise<AutomationChange[]> =>
        (
            await this.#space<{ changes: AutomationChange[] }>(
                'GET',
                `automations/${id(automationId)}/changes?from=${from}&to=${to}`
            )
        ).changes;

    check = (document: AutomationDocument, automation?: string): Promise<AutomationCheckAnswer> =>
        this.#space('POST', 'automations/check', { document, ...(automation && { automation }) });

    create = (document: AutomationDocument, idempotencyKey: string): Promise<AutomationDetail> =>
        this.#space('POST', 'automations', { document, idempotencyKey });

    save = (
        automationId: string,
        save: AutomationSave,
        baseVersion: number,
        idempotencyKey: string
    ): Promise<AutomationDetail> =>
        this.#space('PUT', `automations/${id(automationId)}`, { ...save, baseVersion, idempotencyKey });

    verify = (automationId: string, version: number): Promise<AutomationDetail> =>
        this.#space('POST', `automations/${id(automationId)}/verify`, { version });

    setEnabled = (automationId: string, enabled: boolean): Promise<AutomationDetail & { endedRuns?: number }> =>
        this.#space('PUT', `automations/${id(automationId)}/enabled`, { enabled });

    remove = (automationId: string): Promise<{ automationId: string }> =>
        this.#space('DELETE', `automations/${id(automationId)}`);

    /** `task`: what the run is about, by ID. */
    run = (automationId: string, idempotencyKey: string, task?: string): Promise<AutomationRunListItem> =>
        this.#space('POST', `automations/${id(automationId)}/runs`, { idempotencyKey, ...(task && { task }) });

    /** The tasks of the Space with its statuses and labels. */
    board = (): Promise<BackendTaskBoard> => this.#space('GET', 'tasks');

    createLabel = (name: string, idempotencyKey: string): Promise<BackendTaskLabel> =>
        this.#space('POST', 'labels', { name, idempotencyKey });

    folders = (): Promise<BackendFolder[]> => this.#space('GET', 'folders');

    settings = (): Promise<BackendResolvedSettings> => this.#space('GET', 'settings/resolved');

    /** Who a task can be assigned to, people and roles. A server from before AI roles lists people and does not say so. */
    assignees = async (): Promise<TaskAssignee[]> =>
        (
            await this.#space<(Omit<TaskAssignee, 'kind'> & Partial<TaskAssignee>)[]>(
                'GET',
                ASSIGNEES_WITH_ROLES.slice(1)
            )
        ).map(item => ({
            kind: 'user',
            ...item,
        }));

    runs = (query: {
        automation?: string;
        task?: string;
        filter?: AutomationRunFilter;
        cursor?: string;
        limit?: number;
    }): Promise<AutomationRunsList> => {
        const search = new URLSearchParams();
        for (const [name, value] of Object.entries(query)) if (value !== undefined) search.set(name, String(value));
        return this.#space('GET', `automation-runs?${search}`);
    };

    readRun = (runId: string): Promise<AutomationRunDetail> => this.#space('GET', `automation-runs/${id(runId)}`);

    cancel = (runId: string): Promise<AutomationRunListItem> =>
        this.#space('POST', `automation-runs/${id(runId)}/cancel`);

    retry = (runId: string, idempotencyKey: string): Promise<AutomationRunListItem> =>
        this.#space('POST', `automation-runs/${id(runId)}/retry`, { idempotencyKey });

    again = (runId: string, idempotencyKey: string): Promise<AutomationRunListItem> =>
        this.#space('POST', `automation-runs/${id(runId)}/again`, { idempotencyKey });

    answer = (runId: string, answer: AutomationAnswer, idempotencyKey: string): Promise<AutomationRunListItem> =>
        this.#space('POST', `automation-runs/${id(runId)}/answer`, { ...answer, idempotencyKey });

    /** The path of a route of the daemon as a member of the Space may ask it. Everyone goes this way, the owner of the device too. */
    devicePath = (machineId: string, route: string): string =>
        `/v1/machines/${id(machineId)}/spaces/${id(this.spaceId)}/automations/daemon/v1/${route}`;

    device = <T>(machineId: string, method: BackendMethod, route: string, body?: unknown): Promise<T> =>
        this.#request<T>(method, this.devicePath(machineId, route), body);

    /** A picture of a chat on the device: one that an agent looked at or shared, or a file of a message. */
    deviceImage = async (machineId: string, route: string): Promise<Blob> => {
        try {
            const { bytes, mediaType } = await this.backends.readBinary(
                this.connectionId,
                this.devicePath(machineId, route)
            );
            return new Blob([bytes], { type: mediaType });
        } catch (error) {
            throw errorOf(error);
        }
    };

    stepLog = (machineId: string, runId: string, stepId: string, tail = 200): Promise<AutomationStepLog> =>
        this.device(machineId, 'GET', `automation-runs/${id(runId)}/steps/${id(stepId)}/log?tail=${tail}`);

    #space<T>(method: BackendMethod, route: string, body?: unknown): Promise<T> {
        return this.#request<T>(method, `/v1/spaces/${id(this.spaceId)}/${route}`, body);
    }

    async #request<T>(method: BackendMethod, path: string, body?: unknown): Promise<T> {
        try {
            return await this.backends.request<T>(this.connectionId, method, path, body);
        } catch (error) {
            throw errorOf(error);
        }
    }
}
