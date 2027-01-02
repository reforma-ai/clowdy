import { BACKEND_RESOURCE_ACCESS_MODES, MCP_TRANSPORTS } from '@clowdy/protocol';
import { z } from 'zod';

import { BackendError } from '../errors';

import type { BackendExecution } from '../tasks';

export type JsonObject = Record<string, unknown>;

export const MAX_JSON_BODY = 256 * 1024;
export const MAX_IMPORT_JSON_BODY = 32 * 1024 * 1024;
export const MAX_AUTH_JSON_BODY = 4096;
export const MAX_AUTH_LARGE_JSON_BODY = 100_000;

export interface ReadJsonOptions {
    limit?: number;
    /** When true (default for `/v1/*`), an empty body resolves to `{}`. */
    emptyAsObject?: boolean;
    /** Error code thrown when streaming past `limit`. Defaults to `'too_large'`. */
    overflowCode?: 'too_large' | 'invalid';
    /** Require exact `content-type: application/json` header (used by `/auth/*`). */
    requireJsonContentType?: boolean;
}

/** The body as raw bytes, refused at the limit while it streams in rather than after it is all in memory. */
export async function readBytes(
    request: Request,
    limit: number,
    overflowCode: 'too_large' | 'invalid' = 'too_large'
): Promise<Uint8Array> {
    const chunks: Uint8Array[] = [];
    await passBytes(request, limit, overflowCode, chunk => chunks.push(chunk));
    return Buffer.concat(chunks);
}

/** Goes through the body up to the limit, and keeps nothing of it by itself. */
export async function passBytes(
    request: Request,
    limit: number,
    overflowCode: 'too_large' | 'invalid' = 'too_large',
    take?: (chunk: Uint8Array) => void
): Promise<void> {
    if (Number(request.headers.get('content-length')) > limit) throw new BackendError(overflowCode);
    let total = 0;
    const reader = request.body?.getReader();
    if (reader) {
        for (;;) {
            const next = await reader.read();
            if (next.done) break;
            total += next.value.byteLength;
            if (total > limit) {
                await reader.cancel();
                throw new BackendError(overflowCode);
            }
            take?.(next.value);
        }
    }
}

/** The body as text, refused at the limit while it streams in rather than after it is all in memory. */
export async function readText(
    request: Request,
    limit: number,
    overflowCode: 'too_large' | 'invalid' = 'too_large'
): Promise<string> {
    return Buffer.from(await readBytes(request, limit, overflowCode)).toString();
}

/** Reads and parses a JSON object body within `limit`, preserving empty-body `{}` behavior when requested. */
export async function readJson(request: Request, options: ReadJsonOptions = {}): Promise<JsonObject> {
    const {
        limit = MAX_JSON_BODY,
        emptyAsObject = true,
        overflowCode = 'too_large',
        requireJsonContentType = false,
    } = options;
    if (requireJsonContentType && request.headers.get('content-type') !== 'application/json') {
        throw new BackendError('invalid');
    }
    const text = await readText(request, limit, overflowCode);
    if (emptyAsObject && !text) return {};
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        throw new BackendError('invalid');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new BackendError('invalid');
    return parsed as JsonObject;
}

/** Parses an already-read JSON payload with a strict Zod schema, mapping any schema issue to `BackendError('invalid')`. */
export function parseJson<S extends z.ZodType>(body: unknown, schema: S, detail?: string): z.output<S> {
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw new BackendError('invalid', detail);
    return parsed.data;
}

/** Streaming byte-limited JSON body read + strict Zod parse in one step for special routes outside `dispatch`. */
export async function readParsedJson<S extends z.ZodType>(
    request: Request,
    schema: S,
    options: ReadJsonOptions & { detail?: string } = {}
): Promise<z.output<S>> {
    const body = await readJson(request, options);
    return parseJson(body, schema, options.detail);
}

export function decodeSegment(segment: string, detail?: string): string {
    try {
        return decodeURIComponent(segment);
    } catch {
        throw new BackendError('invalid', detail);
    }
}

/** An execution ID header: short printable text, since it is stored with claims, locations and authorship. */
function executionHeader(request: Request, name: string): string | undefined {
    const value = request.headers.get(name);
    if (!value) return undefined;
    if (value.length > 200 || !/^[\x21-\x7e]+$/.test(value))
        throw new BackendError('invalid', `${name} is not a valid ID`);
    return value;
}

export function executionHeaders(request: Request): BackendExecution {
    return {
        chatId: executionHeader(request, 'x-clowdy-chat'),
        runId: executionHeader(request, 'x-clowdy-run'),
        ownerUserId: executionHeader(request, 'x-clowdy-chat-owner'),
        automationRunId: executionHeader(request, 'x-clowdy-automation-run'),
        rights: executionHeader(request, 'x-clowdy-chat-rights') === 'full' ? 'full' : undefined,
    };
}

export const safeNonNegativeInt = z
    .number()
    .refine(value => Number.isSafeInteger(value) && value >= 0, 'Expected non-negative safe integer');

export const safePositiveInt = z
    .number()
    .refine(value => Number.isSafeInteger(value) && value > 0, 'Expected positive safe integer');

export const printableIdSchema = z
    .string()
    .min(1)
    .max(200)
    .regex(/^[\x21-\x7e]+$/);

export const emptyBodySchema = z.strictObject({});

export const roleSchema = z.enum(['admin', 'member']);
export const spaceAccessSchema = z.enum(['all', 'selected']);

const profileAvatarSchema = z.union([
    z.strictObject({ kind: z.enum(['gaze', 'gravatar']) }),
    z.strictObject({ kind: z.literal('upload'), dataUrl: z.string() }),
]);

export const profileUpdateSchema = z.strictObject({
    name: z.string().optional(),
    avatar: profileAvatarSchema.optional(),
    preferredLocale: z.unknown().optional(),
});

export const createOrganizationSchema = z.strictObject({
    name: z.string(),
});

export const issueInvitationSchema = z.strictObject({
    teamId: z.string(),
    role: roleSchema,
    spaceAccess: spaceAccessSchema,
    spaceIds: z.array(z.string()).max(100).optional(),
    email: z.string().optional(),
    expiresIn: z.number().int().safe().optional(),
});

export const revokeInvitationSchema = z.strictObject({
    teamId: z.string(),
    id: z.string(),
});

// Uses z.object (stripping extra row fields like teamId/userId) because UI callers spread listed membership rows.
const membershipChangeSchema = z.object({
    role: roleSchema,
    spaceAccess: spaceAccessSchema.optional(),
    spaceIds: z.array(z.string()).max(1000).optional(),
});

export const setMemberSchema = z.strictObject({
    teamId: z.string(),
    userId: z.string(),
    membership: z.union([z.null(), roleSchema, membershipChangeSchema]),
});

export const resourceAccessModeSchema = z.enum(BACKEND_RESOURCE_ACCESS_MODES);

export const resourceAccessInputSchema = z.strictObject({
    mode: resourceAccessModeSchema,
    userIds: z.array(z.string().min(1)).max(1000).optional(),
});

const mcpSecretRecordSchema = z.record(z.string(), z.union([z.string(), z.null()]));

export const createMcpServerSchema = z.strictObject({
    spaceId: z.string().min(1).max(200).nullable().optional(),
    name: z.string(),
    transport: z.enum(MCP_TRANSPORTS),
    enabled: z.boolean().optional(),
    command: z.string().optional(),
    args: z.array(z.string()).max(128).optional(),
    env: mcpSecretRecordSchema.optional(),
    url: z.string().optional(),
    headers: mcpSecretRecordSchema.optional(),
    access: resourceAccessInputSchema.optional(),
});

export const patchMcpServerSchema = z.strictObject({
    spaceId: z.string().min(1).max(200).nullable().optional(),
    name: z.string().optional(),
    transport: z.enum(MCP_TRANSPORTS).optional(),
    enabled: z.boolean().optional(),
    command: z.string().optional(),
    args: z.array(z.string()).max(128).optional(),
    env: mcpSecretRecordSchema.optional(),
    url: z.string().optional(),
    headers: mcpSecretRecordSchema.optional(),
    access: resourceAccessInputSchema.optional(),
});

export const mcpAccountPreferenceSchema = z.strictObject({
    enabled: z.boolean(),
});
