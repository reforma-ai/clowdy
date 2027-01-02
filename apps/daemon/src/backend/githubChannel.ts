import { randomUUID } from 'node:crypto';

import { BackendError } from './errors';

import type { RemovalGitScope } from './github';

/** Validates a full git remote branch ref name (which may contain `/` prefixes unlike leaf `branchNameProblem`). */
export function validRemoteBranchName(value: unknown): value is string {
    return (
        typeof value === 'string' &&
        value.length > 0 &&
        value.length <= 255 &&
        !value.startsWith('-') &&
        !value.startsWith('/') &&
        !value.endsWith('/') &&
        !value.endsWith('.') &&
        !value.includes('..') &&
        !value.includes('@{') &&
        // biome-ignore lint/suspicious/noControlCharactersInRegex: reject control characters and git ref metacharacters
        !/[\x00-\x20\x7f~^:?*[\\]/.test(value)
    );
}

export interface EphemeralGitScope {
    backendId: string;
    machineId: string;
    spaceId: string;
    chatId: string;
    folderId: string;
    actorUserId: string;
    /** True only when the backend verified that `actorUserId` is the owner of `machineId`. */
    actorOwner?: boolean;
    repository: string;
    operation: 'clone' | 'fetch' | 'push' | 'delete_branch';
    /** Backend-only pre-chat fetch into the explicitly mapped portable folder */
    initial?: true;
    /** Code beside the branches that this fetch brings too, as a pull request has it (`localAutomationRef`). */
    ref?: string;
    removal?: RemovalGitScope;
    /** The device asked for this access itself, with this ID, and waits for it (`OrganizationGitHub`). */
    request?: string;
}
export interface EphemeralGitRequest extends EphemeralGitScope {
    type: 'github.git';
    id: string;
    token: string;
}
export interface EphemeralGitResponse {
    type: 'github.git.result';
    id: string;
    ok: boolean;
}
interface Pending {
    resolve(): void;
    reject(error: BackendError): void;
    timer: ReturnType<typeof setTimeout>;
}
const refused = () => new BackendError('forbidden', 'Team Git operation failed');
const text = (value: unknown) =>
    typeof value === 'string' && value.length > 0 && value.length <= 200 && /^[\x21-\x7e]+$/.test(value);
function validScope(input: EphemeralGitScope): boolean {
    return (
        [input.backendId, input.machineId, input.spaceId, input.chatId, input.folderId, input.actorUserId].every(
            text
        ) &&
        (input.actorOwner === undefined || typeof input.actorOwner === 'boolean') &&
        typeof input.repository === 'string' &&
        /^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/i.test(input.repository) &&
        !['.', '..'].includes(input.repository.split('/')[1]) &&
        ['clone', 'fetch', 'push', 'delete_branch'].includes(input.operation) &&
        (input.operation === 'delete_branch'
            ? validRemoval(input.removal) && !input.initial
            : input.removal === undefined) &&
        (input.request === undefined ||
            (text(input.request) && !input.initial && ['fetch', 'push'].includes(input.operation))) &&
        (input.ref === undefined || (input.initial === true && /^refs\/[a-z0-9][a-z0-9/-]{0,200}$/.test(input.ref))) &&
        (input.initial === undefined || (input.initial === true && input.operation === 'fetch'))
    );
}
function validRemoval(value: RemovalGitScope | undefined): boolean {
    return (
        !!value &&
        Object.keys(value).every(key => ['operationId', 'journalId', 'fingerprint', 'origin'].includes(key)) &&
        text(value.operationId) &&
        text(value.journalId) &&
        /^[a-f0-9]{64}$/.test(value.fingerprint) &&
        !!value.origin &&
        Object.keys(value.origin).every(key => ['branch', 'commit', 'url'].includes(key)) &&
        validRemoteBranchName(value.origin.branch) &&
        /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.origin.commit) &&
        typeof value.origin.url === 'string' &&
        value.origin.url.length > 0 &&
        value.origin.url.length <= 2048 &&
        !/[\r\n\0]/.test(value.origin.url)
    );
}
export const DEFAULT_EPHEMERAL_GIT_TIMEOUT_MS = 130_000;
export const MAX_EPHEMERAL_GIT_TIMEOUT_MS = 150_000;

/** One already-authenticated socket session. Never persist send payloads, queue offline, retry, or copy them into durable envelopes. */
export class EphemeralGitChannel {
    private readonly pending = new Map<string, Pending>();
    private closed = false;
    constructor(
        private readonly scope: { backendId: string; machineId: string },
        private readonly send: (message: EphemeralGitRequest) => boolean,
        private readonly timeoutMs = DEFAULT_EPHEMERAL_GIT_TIMEOUT_MS
    ) {
        if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_EPHEMERAL_GIT_TIMEOUT_MS)
            throw new BackendError('invalid');
    }
    execute(scope: EphemeralGitScope, token: string): Promise<void> {
        if (
            this.closed ||
            this.pending.size >= 16 ||
            !validScope(scope) ||
            scope.backendId !== this.scope.backendId ||
            scope.machineId !== this.scope.machineId ||
            typeof token !== 'string' ||
            !token ||
            token.length > 16_384
        )
            return Promise.reject(refused());
        const id = randomUUID();
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(refused());
            }, this.timeoutMs);
            this.pending.set(id, { resolve, reject, timer });
            try {
                if (!this.send({ type: 'github.git', id, ...scope, token })) this.fail(id);
            } catch {
                this.fail(id);
            }
        });
    }
    /** Dispatch only from the very socket this object belongs to; a replacement socket gets a new channel. */
    receive(message: unknown): void {
        if (!message || typeof message !== 'object') return;
        const data = message as Record<string, unknown>;
        if (
            data.type !== 'github.git.result' ||
            typeof data.id !== 'string' ||
            typeof data.ok !== 'boolean' ||
            Object.keys(data).some(key => !['type', 'id', 'ok'].includes(key))
        )
            return;
        const pending = this.pending.get(data.id);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pending.delete(data.id);
        if (data.ok) pending.resolve();
        else pending.reject(refused());
    }
    private fail(id: string): void {
        const pending = this.pending.get(id);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pending.delete(id);
        pending.reject(refused());
    }
    disconnect(): void {
        this.closed = true;
        for (const id of this.pending.keys()) this.fail(id);
    }
}
/**
 * Socket-local worker receiver. Resolve checks current actor/Space access and exact repository mapping on this machine.
 * The returned built-in operation alone may receive the token; never pass it to a generic WorkerOp or receipt/outbox.
 */
export class EphemeralGitReceiver {
    private static readonly MAX_SEEN = 1024;
    private readonly seen = new Set<string>();
    private readonly stop = new AbortController();
    constructor(
        private readonly scope: { backendId: string; machineId: string },
        private readonly resolve: (
            scope: EphemeralGitScope
        ) => Promise<(token: string, signal: AbortSignal) => Promise<void>>,
        private readonly send: (response: EphemeralGitResponse) => void
    ) {}
    async receive(message: unknown): Promise<void> {
        if (this.stop.signal.aborted || !message || typeof message !== 'object') return;
        const input = message as EphemeralGitRequest;
        if (
            input.type !== 'github.git' ||
            !text(input.id) ||
            !validScope(input) ||
            input.backendId !== this.scope.backendId ||
            input.machineId !== this.scope.machineId ||
            typeof input.token !== 'string' ||
            !input.token ||
            input.token.length > 16_384 ||
            Object.keys(input).some(
                key =>
                    ![
                        'type',
                        'id',
                        'backendId',
                        'machineId',
                        'spaceId',
                        'chatId',
                        'folderId',
                        'actorUserId',
                        'actorOwner',
                        'repository',
                        'operation',
                        'token',
                        'initial',
                        'ref',
                        'removal',
                        'request',
                    ].includes(key)
            )
        )
            return;
        // Deduplicate recent IDs with bounded FIFO eviction so long-lived sockets keep working past 1,024 calls.
        if (this.seen.has(input.id)) return;
        if (this.seen.size >= EphemeralGitReceiver.MAX_SEEN) {
            const oldest = this.seen.values().next().value;
            if (oldest !== undefined) this.seen.delete(oldest);
        }
        this.seen.add(input.id);
        let ok = false;
        try {
            const { backendId, machineId, spaceId, chatId, folderId, actorUserId, repository, operation } = input;
            const run = await this.resolve({
                backendId,
                machineId,
                spaceId,
                chatId,
                folderId,
                actorUserId,
                ...(input.actorOwner !== undefined && { actorOwner: input.actorOwner }),
                repository,
                operation,
                ...(input.initial && { initial: true as const }),
                ...(input.ref && { ref: input.ref }),
                ...(input.removal && { removal: input.removal }),
                ...(input.request && { request: input.request }),
            });
            this.stop.signal.throwIfAborted();
            await run(input.token, this.stop.signal);
            ok = true;
        } catch {
            /* Only fixed status is allowed onto the socket; errors may contain credentials. */
        }
        if (!this.stop.signal.aborted) this.send({ type: 'github.git.result', id: input.id, ok });
    }
    disconnect(): void {
        this.stop.abort();
    }
}
