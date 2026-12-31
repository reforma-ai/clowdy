import { z } from 'zod';

import { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS_PER_MESSAGE } from './api';
import { shownRunStatus } from './domain';

import type { Run, SyncedComposerDoc, SyncedComposerNode, WorktreeName, WorktreeNamesUpdate } from './domain';

/** Maximum nesting depth of a synced composer JSON document. */
export const MAX_COMPOSER_DOC_DEPTH = 32;
/** Maximum total nodes in a synced composer JSON document. */
export const MAX_COMPOSER_DOC_NODES = 10_000;
/** Maximum length of a synced composer draft key (`<chatId>` or `question:<chatId>:<questionId>...`). */
export const MAX_COMPOSER_DRAFT_KEY_LENGTH = 512;
/** Maximum read entries accepted in one `PUT /chat-read` request. */
export const MAX_CHAT_READ_ENTRIES = 5_000;
/** Maximum entries in synced worktree/chat order arrays and creation maps. */
export const MAX_UI_ORDER_ITEMS = 5_000;
/** Maximum encoded size of an update or the saved names in one project document. */
export const MAX_WORKTREE_NAMES_BYTES = 1024 * 1024;

const COMPOSER_NODE_KEYS = new Set(['type', 'attrs', 'content', 'marks', 'text']);
const COMPOSER_MARK_KEYS = new Set(['type', 'attrs']);
const SAFE_ID_PATTERN = /^[A-Za-z0-9_-]{1,200}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are refused in draft keys
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidMark(value: unknown): boolean {
    if (!isPlainObject(value)) return false;
    for (const key of Object.keys(value)) {
        if (!COMPOSER_MARK_KEYS.has(key)) return false;
    }
    if (typeof value.type !== 'string' || value.type.length === 0 || value.type.length > 64) return false;
    if (value.attrs !== undefined && !isPlainObject(value.attrs)) return false;
    return true;
}

/** Validates a TipTap / ProseMirror `doc` tree iteratively with strict key, depth, and node-count bounds. */
export function isValidSyncedComposerDoc(value: unknown): value is SyncedComposerDoc {
    if (!isPlainObject(value) || value.type !== 'doc') return false;
    const stack: Array<{ node: unknown; depth: number }> = [{ node: value, depth: 0 }];
    let visited = 0;

    while (stack.length > 0) {
        const current = stack.pop()!;
        if (current.depth > MAX_COMPOSER_DOC_DEPTH) return false;
        visited++;
        if (visited > MAX_COMPOSER_DOC_NODES) return false;

        const node = current.node;
        if (!isPlainObject(node)) return false;
        for (const key of Object.keys(node)) {
            if (!COMPOSER_NODE_KEYS.has(key)) return false;
        }
        if (typeof node.type !== 'string' || node.type.length === 0 || node.type.length > 64) return false;
        if (node.text !== undefined && typeof node.text !== 'string') return false;
        if (node.attrs !== undefined && !isPlainObject(node.attrs)) return false;
        if (node.marks !== undefined && (!Array.isArray(node.marks) || !node.marks.every(isValidMark))) return false;
        if (node.content !== undefined) {
            if (!Array.isArray(node.content)) return false;
            for (const child of node.content) {
                stack.push({ node: child, depth: current.depth + 1 });
            }
        }
    }

    return true;
}

/** Whether a synced composer document contains any non-whitespace text or mention chip. */
export function syncedComposerDocHasContent(doc: SyncedComposerDoc): boolean {
    const stack: SyncedComposerNode[] = [doc];
    while (stack.length > 0) {
        const node = stack.pop()!;
        if (node.type === 'composerMention') return true;
        if (node.type === 'text' && node.text?.trim()) return true;
        if (node.content) {
            for (const child of node.content) stack.push(child);
        }
    }
    return false;
}

const BLOCK_CONTAINERS = new Set(['doc', 'bulletList', 'orderedList', 'blockquote', 'listItem']);

/** Extracts plain text lines from a synced composer document for lightweight activity titles. */
export function syncedComposerDocText(doc: SyncedComposerDoc): string {
    const blocks: string[] = [];
    const walkBlock = (node: SyncedComposerNode): string => {
        if (node.type === 'text') return node.text ?? '';
        if (node.type === 'hardBreak') return '\n';
        if (node.type === 'composerMention') {
            const label =
                typeof node.attrs?.label === 'string'
                    ? node.attrs.label
                    : typeof node.attrs?.id === 'string'
                      ? node.attrs.id
                      : '';
            const trigger =
                typeof node.attrs?.mentionSuggestionChar === 'string'
                    ? node.attrs.mentionSuggestionChar
                    : typeof node.attrs?.trigger === 'string'
                      ? node.attrs.trigger
                      : '@';
            return label ? `${trigger}${label}` : '';
        }
        const sep = BLOCK_CONTAINERS.has(node.type) ? '\n' : '';
        return (node.content ?? []).map(walkBlock).join(sep);
    };

    for (const child of doc.content ?? []) {
        blocks.push(walkBlock(child));
    }
    return blocks.join('\n').trim();
}

/** What `failure:<chatId>` holds once the person saw the chat fail. A run goes on under its ID after a failure, so the time tells two failures apart. */
export function failureReadId(run: Pick<Run, 'id' | 'status' | 'finishedAt'>): string | undefined {
    return run.status === 'failed' ? `${run.id}:${run.finishedAt ?? 0}` : undefined;
}

/** A seen question does not change waiting state. A later request in the same run has a newer durable sequence. */
export function questionReadId(run: Pick<Run, 'id' | 'status' | 'awaitingUser' | 'attentionSeq'>): string | undefined {
    return shownRunStatus(run) === 'waiting_user' && run.attentionSeq !== undefined
        ? `${run.id}:${run.attentionSeq}`
        : undefined;
}

/** Extracts the `chatId` from a read-state target key (`<chatId>`, `reply:<chatId>` `failure:<chatId>` or `question:<chatId>`), or `undefined` if malformed. */
export function chatIdFromReadTargetKey(targetKey: string): string | undefined {
    const raw = targetKey.replace(/^(?:reply|failure|question):/, '');
    return SAFE_ID_PATTERN.test(raw) ? raw : undefined;
}

/** Extracts the `chatId` from a synced composer draft key (`<chatId>` or `question:<chatId>:<questionId>...`). */
export function chatIdFromComposerDraftKey(draftKey: string): string | undefined {
    if (draftKey.length === 0 || draftKey.length > MAX_COMPOSER_DRAFT_KEY_LENGTH || CONTROL_CHAR_PATTERN.test(draftKey))
        return undefined;
    if (SAFE_ID_PATTERN.test(draftKey)) return draftKey;
    if (!draftKey.startsWith('question:')) return undefined;
    const rest = draftKey.slice('question:'.length);
    const separator = rest.indexOf(':');
    if (separator <= 0) return undefined;
    const chatId = rest.slice(0, separator);
    const questionPart = rest.slice(separator + 1);
    if (!SAFE_ID_PATTERN.test(chatId) || questionPart.length === 0 || questionPart.startsWith(':')) return undefined;
    return chatId;
}

/** Extracts the `questionId` from a `question:<chatId>:<questionId>...` draft key, for the answer, its sub-questions and the note alike. */
export function questionIdFromComposerDraftKey(draftKey: string): string | undefined {
    const chatId = chatIdFromComposerDraftKey(draftKey);
    if (!chatId || chatId === draftKey) return undefined;
    return draftKey.slice(`question:${chatId}:`.length).split(':', 1)[0];
}

/** `error.details.reason` of a refused draft upsert: the question has its answer, so nothing typed for it can still be sent. */
export const QUESTION_ANSWERED_REASON = 'question-answered';

/** Validates that `draftKey` is either `chatId` or a well-formed `question:<chatId>:<questionId>...` key. */
export function isValidComposerDraftKey(draftKey: string, chatId: string): boolean {
    return SAFE_ID_PATTERN.test(chatId) && chatIdFromComposerDraftKey(draftKey) === chatId;
}

export const syncedComposerDocSchema = z.custom<SyncedComposerDoc>(isValidSyncedComposerDoc, {
    message: 'Expected a valid composer document with type "doc"',
});

export const syncedAttachmentSchema = z.strictObject({
    id: z.string().regex(SAFE_ID_PATTERN),
    name: z.string().min(1).max(500),
    mediaType: z.string().min(1).max(200),
    size: z.number().int().nonnegative().max(MAX_ATTACHMENT_BYTES),
});

export const syncedDraftFileSchema = z.strictObject({
    key: z.string().min(1).max(200),
    name: z.string().min(1).max(500),
    mediaType: z.string().min(1).max(200),
    size: z.number().int().nonnegative().max(MAX_ATTACHMENT_BYTES),
    attachment: syncedAttachmentSchema,
});

export const syncedReplyMessageSchema = z.strictObject({
    role: z.enum(['user', 'assistant']),
    text: z.string().max(200_000),
    itemId: z.string().min(1).max(200).optional(),
    chatId: z.string().min(1).max(200).optional(),
});

export const syncedWorkspaceChoiceSchema = z.union([
    z.strictObject({
        mode: z.literal('new'),
        base: z.string().min(1).max(300).optional(),
        branchPrefix: z.string().max(500).optional(),
        branchName: z.string().max(200).optional(),
    }),
    z.strictObject({ mode: z.literal('existing'), path: z.string().min(1).max(4096) }),
    z.strictObject({ mode: z.literal('main'), branch: z.string().max(1000) }),
]);

export const chatReadUpdateSchema = z
    .strictObject({
        seedSince: z.number().int().nonnegative().optional(),
        since: z.number().int().nonnegative().optional(),
        seen: z
            .record(
                z.string().refine(key => chatIdFromReadTargetKey(key) !== undefined, 'Invalid read target key'),
                z.string().min(1).max(256)
            )
            .refine(map => Object.keys(map).length <= MAX_CHAT_READ_ENTRIES, 'Too many chat read entries')
            .optional(),
    })
    .refine(
        body => body.seedSince !== undefined || body.since !== undefined || body.seen !== undefined,
        'At least one of seedSince, since, or seen is required'
    );

export const syncedComposerDraftInputSchema = z.strictObject({
    chatId: z.string().regex(SAFE_ID_PATTERN),
    doc: syncedComposerDocSchema,
    files: z.array(syncedDraftFileSchema).max(MAX_ATTACHMENTS_PER_MESSAGE),
    reply: syncedReplyMessageSchema.optional(),
});

export const syncedNewChatDraftInputSchema = z.strictObject({
    folderId: z.string().regex(SAFE_ID_PATTERN).nullable(),
    workspace: syncedWorkspaceChoiceSchema.nullable(),
    doc: syncedComposerDocSchema,
    files: z.array(syncedDraftFileSchema).max(MAX_ATTACHMENTS_PER_MESSAGE),
    attachments: z.array(syncedAttachmentSchema).max(MAX_ATTACHMENTS_PER_MESSAGE),
    reply: syncedReplyMessageSchema.optional(),
    engine: z.string().min(1).max(64).optional(),
    model: z.string().min(1).max(200).optional(),
    effort: z.string().min(1).max(64).optional(),
    fast: z.boolean().optional(),
    taskId: z.string().regex(SAFE_ID_PATTERN).optional(),
});

export const projectUiOrderInputSchema = z.strictObject({
    worktreeOrder: z.array(z.string().min(1).max(4096)).max(MAX_UI_ORDER_ITEMS),
    worktreeCreations: z
        .record(
            z.string().min(1).max(4096),
            z.strictObject({
                time: z.number().int().nonnegative(),
                chatId: z.string().regex(SAFE_ID_PATTERN),
            })
        )
        .refine(map => Object.keys(map).length <= MAX_UI_ORDER_ITEMS, 'Too many worktree creation entries'),
    worktreeMoves: z.array(z.string().min(1).max(4096)).max(MAX_UI_ORDER_ITEMS),
    chatOrder: z.array(z.string().regex(SAFE_ID_PATTERN)).max(MAX_UI_ORDER_ITEMS),
});

export const worktreeNamesUpdateSchema = z.strictObject({
    names: z
        .array(
            z.strictObject({
                keys: z.array(z.string().min(1).max(4096)).min(1).max(16),
                name: z.string().max(4096).optional(),
            })
        )
        .max(5000),
});

/** Prefer the latest explicit edit when a worktree's paths have separate entries. */
export function preferredWorktreeName(names: Iterable<WorktreeName>): WorktreeName | undefined {
    let selected: WorktreeName | undefined;
    for (const name of names) {
        if (!selected || (name.editedRevision ?? 0) > (selected.editedRevision ?? 0)) selected = name;
    }
    return selected;
}

/** Merge worktree paths, keeping the latest explicit edit when aliases are discovered. */
export function applyWorktreeNames(
    names: readonly WorktreeName[],
    update: WorktreeNamesUpdate,
    revision?: number
): WorktreeName[] {
    const entries = new Set(names);
    const byKey = new Map(names.flatMap(entry => entry.keys.map(key => [key, entry] as const)));

    for (const change of update.names) {
        if (change.keys.length === 0) continue;
        const matches = new Set(
            change.keys.map(key => byKey.get(key)).filter((entry): entry is WorktreeName => entry !== undefined)
        );
        const saved = preferredWorktreeName(matches);
        const replacement = change.name?.trim();
        const name = replacement ?? saved?.name;
        if (name === undefined) continue;
        if (matches.size === 1 && saved?.name === name && change.keys.every(key => byKey.get(key) === saved)) continue;

        const keys = new Set(change.keys);
        for (const match of matches) {
            entries.delete(match);
            for (const key of match.keys) keys.add(key);
        }
        const editedRevision = replacement === undefined ? saved?.editedRevision : revision;
        const entry = { keys: [...keys], name, ...(editedRevision !== undefined && { editedRevision }) };
        entries.add(entry);
        for (const key of keys) byKey.set(key, entry);
    }

    return [...entries];
}
