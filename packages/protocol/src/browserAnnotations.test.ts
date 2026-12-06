import { describe, expect, it } from 'vitest';

import { browserAnnotationSchema, MAX_BROWSER_COMMENT_CHARS } from './browserAnnotations';
import { commandSchema } from './commands';

const document = { kind: 'opaque', generation: '12345678-1234-4123-8123-123456789abc' };
const annotation = {
    version: 1,
    id: 'comment-1',
    owner: { projectId: 'project-1', draftId: 'draft-1' },
    comment: 'Change this',
    page: { url: 'https://example.com/', document, frame: document },
    viewport: { width: 800, height: 600 },
    target: { kind: 'regions', rects: [{ x: 2, y: 3, width: 20, height: 30 }] },
    screenshotId: 'image-1',
};

describe('browser annotation evidence', () => {
    it('accepts a comment bound to its marked screenshot', () => {
        expect(browserAnnotationSchema.parse(annotation)).toEqual(annotation);
    });

    it('rejects malformed and unbounded evidence', () => {
        expect(
            browserAnnotationSchema.safeParse({ ...annotation, comment: 'x'.repeat(MAX_BROWSER_COMMENT_CHARS + 1) })
                .success
        ).toBe(false);
        expect(browserAnnotationSchema.safeParse({ ...annotation, screenshotId: '' }).success).toBe(false);
        expect(
            browserAnnotationSchema.safeParse({ ...annotation, target: { kind: 'regions', rects: [] } }).success
        ).toBe(false);
    });

    it('retains annotations on a chat send and rejects an excessive collection', () => {
        const send = {
            requestId: 'request-1',
            type: 'chat.send',
            chatId: 'chat-1',
            text: '',
            annotations: [annotation],
        };
        expect(commandSchema.parse(send)).toEqual(send);
        expect(commandSchema.safeParse({ ...send, annotations: Array(9).fill(annotation) }).success).toBe(false);
    });
});
