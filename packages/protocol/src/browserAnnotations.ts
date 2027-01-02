import { z } from 'zod';

import { browserDocumentSchema, MAX_BROWSER_URL_CHARS } from './browser';

/** Bounds apply independently of ordinary message attachments. */
export const MAX_BROWSER_COMMENTS = 8;
export const MAX_BROWSER_COMMENT_CHARS = 4000;
export const MAX_BROWSER_COMMENT_IMAGE_BYTES = 3 * 1024 * 1024;
export const MAX_BROWSER_COMMENT_IMAGE_TOTAL_BYTES = 8 * 1024 * 1024;

const DRAFT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function parseNewChatDraftKey(projectId: string, key: string): { id: string; ask: boolean } | undefined {
    const ask = key.startsWith(`@new-chat:ask-${projectId}:`);
    const prefix = `@new-chat:${ask ? 'ask-' : ''}${projectId}:`;
    if (!projectId || !key.startsWith(prefix)) return undefined;
    const id = key.slice(prefix.length);
    return DRAFT_UUID.test(id) ? { id, ask } : undefined;
}

/** Build the annotation draft key for an unstarted chat draft in a project. */
export function newChatAnnotationDraftKey(projectId: string, draftId: string, ask = false): string {
    return `@new-chat:${ask ? 'ask-' : ''}${projectId}:${draftId}`;
}

/** Whether a draft reference names an unstarted chat in this project. */
export function isNewChatDraftKey(projectId: string, key: string): boolean {
    return parseNewChatDraftKey(projectId, key) !== undefined;
}

/** Translate a sidebar draft key into the device project's namespace without changing its identity. */
export function rebindNewChatDraftKey(
    draftKey: string,
    fromProjectId: string,
    toProjectId: string
): string | undefined {
    const draft = parseNewChatDraftKey(fromProjectId, draftKey);
    return draft && toProjectId ? `@new-chat:${draft.ask ? 'ask-' : ''}${toProjectId}:${draft.id}` : undefined;
}

const id = z.string().min(1).max(200);
const coordinate = z.number().finite().min(-1_000_000).max(1_000_000);
const size = z.number().finite().positive().max(1_000_000);
const rect = z.object({ x: coordinate, y: coordinate, width: size, height: size }).strict();

/** A snapshot of page evidence. All page-derived strings are untrusted. */
export const browserAnnotationSchema = z
    .object({
        version: z.literal(1),
        id,
        /** Draft identity is descriptive; the daemon must authorize ownership separately. */
        owner: z.object({ projectId: id, draftId: id }).strict(),
        comment: z.string().trim().min(1).max(MAX_BROWSER_COMMENT_CHARS),
        page: z
            .object({
                url: z.string().min(1).max(MAX_BROWSER_URL_CHARS),
                title: z.string().max(512).optional(),
                document: browserDocumentSchema,
                frame: browserDocumentSchema,
            })
            .strict(),
        viewport: z.object({ width: size, height: size }).strict(),
        target: z.discriminatedUnion('kind', [
            z
                .object({
                    kind: z.literal('element'),
                    rect,
                    selector: z.string().max(2048).optional(),
                    text: z.string().max(4000).optional(),
                })
                .strict(),
            z
                .object({ kind: z.literal('text'), rects: z.array(rect).min(1).max(32), text: z.string().max(4000) })
                .strict(),
            z.object({ kind: z.literal('regions'), rects: z.array(rect).min(1).max(32) }).strict(),
        ]),
        /** Identifies the separately stored marked viewport image; never a filesystem path. */
        screenshotId: id,
    })
    .strict();

export type BrowserAnnotation = z.infer<typeof browserAnnotationSchema>;
