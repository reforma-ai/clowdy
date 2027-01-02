'use client';

import Mention from '@tiptap/extension-mention';
import { ReactNodeViewRenderer } from '@tiptap/react';

import { RichInputMentionNodeView } from './RichInputMentionNodeView';

const MENTION_KINDS = new Set([
    'file',
    'variable',
    'layer',
    'command',
    'link',
    'integration',
    'task',
    'doc',
    'chat',
    'attachment',
    'quote',
    'automation',
]);

function isQuotePayload(data: Record<string, unknown>): boolean {
    if (typeof data.id !== 'string' || !data.id) return false;
    if (typeof data.text !== 'string' || !data.text) return false;
    if (
        typeof data.from !== 'number' ||
        !Number.isInteger(data.from) ||
        data.from < 1 ||
        typeof data.to !== 'number' ||
        !Number.isInteger(data.to) ||
        data.to < data.from
    ) {
        return false;
    }
    if (data.kind === 'terminal') return typeof data.label === 'string' && data.label.trim().length > 0;
    if (data.kind === 'file') return typeof data.path === 'string' && data.path.length > 0;
    return false;
}

/** Reject malformed clipboard atoms so their visible text is preserved by the HTML parser. */
export function isComposerMentionElement(element: Element): boolean {
    if (element.getAttribute('data-type') !== 'composerMention' || !element.getAttribute('data-id')) return false;
    const kind = element.getAttribute('data-kind') ?? 'file';
    if (!MENTION_KINDS.has(kind)) return false;

    const raw = element.getAttribute('data-payload');
    if (raw == null) return !['task', 'chat', 'command', 'file', 'doc', 'quote', 'automation'].includes(kind);
    try {
        const data: unknown = JSON.parse(raw);
        if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
        if (kind === 'quote') return isQuotePayload(data as Record<string, unknown>);
        const field =
            kind === 'task'
                ? 'key'
                : kind === 'chat'
                  ? 'chatId'
                  : kind === 'command' || kind === 'automation'
                    ? 'name'
                    : kind === 'file' || kind === 'doc'
                      ? 'path'
                      : undefined;
        return (
            !field ||
            (typeof (data as Record<string, unknown>)[field] === 'string' && !!(data as Record<string, string>)[field])
        );
    } catch {
        return false;
    }
}

export const ComposerMention = Mention.extend({
    name: 'composerMention',

    parseHTML() {
        return [
            {
                tag: 'span[data-type="composerMention"]',
                getAttrs: element => (isComposerMentionElement(element) ? null : false),
            },
        ];
    },

    addAttributes() {
        return {
            ...this.parent?.(),
            kind: {
                default: 'file',
                parseHTML: element => element.getAttribute('data-kind'),
                renderHTML: attributes => {
                    if (!attributes.kind) {
                        return {};
                    }

                    return { 'data-kind': attributes.kind };
                },
            },
            data: {
                default: null,
                parseHTML: element => {
                    const raw = element.getAttribute('data-payload');

                    if (!raw) {
                        return null;
                    }

                    try {
                        return JSON.parse(raw) as unknown;
                    } catch {
                        return null;
                    }
                },
                renderHTML: attributes => {
                    if (attributes.data == null) {
                        return {};
                    }

                    try {
                        return { 'data-payload': JSON.stringify(attributes.data) };
                    } catch {
                        return {};
                    }
                },
            },
        };
    },

    addNodeView() {
        return ReactNodeViewRenderer(RichInputMentionNodeView, {
            as: 'span',
            className: 'rich-input-mention',
        });
    },
});
