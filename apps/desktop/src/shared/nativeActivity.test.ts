import { describe, expect, it } from 'vitest';

import {
    parseNativeActivityNotification,
    parseNativeActivityPopoverSize,
    parseNativeActivitySnapshot,
    parseNativeActivityTarget,
} from './nativeActivity';

const snapshot = {
    version: 1,
    enabled: true,
    status: 'ready',
    counts: { working: 1, unread: 0, attention: 0, drafts: 0 },
    groups: [
        {
            projectId: 'space',
            name: 'Space',
            entries: [
                {
                    id: 'run',
                    title: 'Chat',
                    target: { projectId: 'space', chatId: 'chat', runId: 'run' },
                    depth: 0,
                    working: true,
                    unread: false,
                    attention: false,
                    draft: false,
                    context: false,
                },
            ],
        },
    ],
};
describe('native activity boundary', () => {
    it('accepts grouped counts, icons, and agent metadata without forwarding unknown fields', () => {
        expect(parseNativeActivitySnapshot({ ...snapshot, token: 'secret' })).toEqual(snapshot);
        const enriched = {
            ...snapshot,
            groups: [
                {
                    ...snapshot.groups[0],
                    icon: { hue: 210, personal: false },
                    entries: [{ ...snapshot.groups[0].entries[0], kind: 'subagent' as const, engine: 'claude' }],
                },
            ],
        };
        expect(parseNativeActivitySnapshot(enriched)).toEqual(enriched);
    });
    it('accepts what the Dynamic Island shows and rejects a row it cannot draw', () => {
        const entry = {
            id: 'chat',
            title: 'Chat',
            kind: 'chat' as const,
            engine: 'codex',
            depth: 1,
            space: 'Space',
            tone: 'accent' as const,
            ring: false,
            live: true,
            progress: { completed: 1, total: 3 },
            projectId: 'space',
            chatId: 'chat',
        };
        const group = {
            title: 'Space',
            waiting: false,
            icon: { hue: 210 },
            iconDataUrl: 'data:image/png;base64,AAAA',
            entries: [entry],
        };
        const parse = (island: unknown) => parseNativeActivitySnapshot({ ...snapshot, island });
        expect(parse([{ ...group, token: 'secret' }])).toEqual({ ...snapshot, island: [group] });
        expect(parse([])).toEqual({ ...snapshot, island: [] });
        expect(parseNativeActivitySnapshot({ ...snapshot, automatic: true })).toEqual({ ...snapshot, automatic: true });
        expect(parse([{ ...group, iconDataUrl: 'https://example.com/a.png' }])).toBeUndefined();
        expect(parse([{ ...group, entries: [{ ...entry, tone: 'pink' }] }])).toBeUndefined();
        expect(parse([{ ...group, entries: [{ ...entry, progress: { completed: -1, total: 3 } }] }])).toBeUndefined();
        expect(parse([{ ...group, entries: Array(9).fill(entry) }])).toBeUndefined();
    });
    it('rejects a target belonging to another space', () => {
        expect(
            parseNativeActivitySnapshot({ ...snapshot, groups: [{ ...snapshot.groups[0], projectId: 'other' }] })
        ).toBeUndefined();
    });
    it('rejects negative counts', () => {
        expect(
            parseNativeActivitySnapshot({ ...snapshot, counts: { ...snapshot.counts, working: -1 } })
        ).toBeUndefined();
    });
    it('rejects malformed nested rows and unsupported versions', () => {
        expect(
            parseNativeActivitySnapshot({ ...snapshot, groups: [{ ...snapshot.groups[0], entries: [null] }] })
        ).toBeUndefined();
        expect(parseNativeActivitySnapshot({ ...snapshot, version: 2 })).toBeUndefined();
    });
    it('allows an unsent draft but refuses an empty destination', () => {
        expect(parseNativeActivityTarget({ projectId: 'space', chatId: '', newDraftId: 'draft' })).toEqual({
            projectId: 'space',
            chatId: '',
            newDraftId: 'draft',
        });
        expect(parseNativeActivityTarget({ projectId: 'space', chatId: '' })).toBeUndefined();
    });
    it('validates popover sizes and rejects out-of-range dimensions', () => {
        expect(parseNativeActivityPopoverSize(null)).toBeNull();
        expect(parseNativeActivityPopoverSize({ width: 348.4, height: 220.6 })).toEqual({ width: 348, height: 221 });
        expect(parseNativeActivityPopoverSize({ width: 100, height: 200 })).toBeUndefined();
        expect(parseNativeActivityPopoverSize({ width: 300, height: Number.POSITIVE_INFINITY })).toBeUndefined();
    });
    it('validates island notifications and rejects malformed payloads', () => {
        expect(
            parseNativeActivityNotification({
                kind: 'completion',
                title: 'Chat',
                body: 'Chat finished',
                projectName: 'Space',
                projectIcon: { hue: 210, personal: false },
                projectIconDataUrl: 'data:image/png;base64,AAAA',
                projectId: 'p1',
                chatId: 'c1',
                extra: 'ignored',
            })
        ).toEqual({
            kind: 'completion',
            title: 'Chat',
            body: 'Chat finished',
            projectName: 'Space',
            projectIcon: { hue: 210, personal: false },
            projectIconDataUrl: 'data:image/png;base64,AAAA',
            projectId: 'p1',
            chatId: 'c1',
        });
        expect(
            parseNativeActivityNotification({
                kind: 'completion',
                title: 'Chat',
                body: 'Done',
                projectIcon: { hue: 400 },
                projectId: 'p1',
                chatId: 'c1',
            })
        ).toBeUndefined();
        expect(
            parseNativeActivityNotification({
                kind: 'completion',
                title: 'Chat',
                body: 'Done',
                projectIconDataUrl: 'data:image/svg+xml;base64,AAAA',
                projectId: 'p1',
                chatId: 'c1',
            })
        ).toBeUndefined();
        expect(
            parseNativeActivityNotification({
                kind: 'unknown',
                title: 'Chat',
                body: 'Done',
                projectId: 'p1',
                chatId: 'c1',
            })
        ).toBeUndefined();
        expect(
            parseNativeActivityNotification({ title: 'Chat', body: 'Done', projectId: '', chatId: 'c1' })
        ).toBeUndefined();
    });
});
