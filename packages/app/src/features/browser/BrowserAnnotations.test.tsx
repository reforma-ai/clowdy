// @vitest-environment happy-dom
import { docMentions } from '@clowdy/components/RichInput';
import { toast } from '@clowdy/components/Toast';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { NewChatDrafts } from '../../stores/NewChatDrafts';
import { addAnnotationReference, annotationDraftOf } from '../chats/composerAnnotations';
import { useRegisterDraftSender } from '../chats/composerBridge';
import { draftOf, saveDraft } from '../chats/composerDrafts';
import { AnnotationComposerCard } from './AnnotationComposerCard';
import { annotationOwner, saveChangedAnnotation, saveNewAnnotation, useBrowserAnnotations } from './BrowserAnnotations';
import { annotationComposerDock } from './browserAnnotationDock';

import type {
    BrowserAnnotationCommand,
    BrowserAnnotationEvent,
    BrowserAnnotationResult,
} from '../../bridge/browserAnnotation';
import type { AnnotationDraftState, Transport } from '../../daemon/transport';
import type { Retarget } from './BrowserAnnotations';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('browser comment ownership', () => {
    afterEach(() => localStorage.clear());

    it('maps a zoomed selection into the fitted page and clamps the composer within its edges', () => {
        const area = { x: 40, y: 20, width: 400, height: 300 };
        expect(annotationComposerDock(area, { x: 50, y: 50, viewport: { width: 200, height: 150 } })).toEqual({
            width: 260,
            maxHeight: 132,
            left: 172,
            top: 42,
        });
        expect(annotationComposerDock(area, { x: 190, y: 145, viewport: { width: 200, height: 150 } })).toEqual({
            width: 320,
            maxHeight: 132,
            left: 92,
            top: 180,
        });
    });

    it('uses a side dock on a short page and constrains both dimensions in a tiny page', () => {
        expect(
            annotationComposerDock(
                { x: 0, y: 0, width: 600, height: 130 },
                { x: 100, y: 65, viewport: { width: 600, height: 130 } }
            )
        ).toEqual({
            width: 320,
            maxHeight: 114,
            left: 132,
            top: 8,
        });
        expect(
            annotationComposerDock(
                { x: 0, y: 0, width: 120, height: 70 },
                { x: 110, y: 65, viewport: { width: 120, height: 70 } }
            )
        ).toEqual({
            width: 104,
            maxHeight: 54,
            left: 8,
            top: 8,
        });
    });

    it('changes the dock when the single-line composer grows', () => {
        const area = { x: 0, y: 0, width: 600, height: 130 };
        const anchor = { x: 100, y: 65, viewport: { width: 600, height: 130 } };
        expect(annotationComposerDock(area, anchor, 44)).toEqual({ width: 320, maxHeight: 114, left: 132, top: 31 });
        expect(annotationComposerDock(area, anchor, 100)).toEqual({ width: 320, maxHeight: 114, left: 132, top: 8 });
    });

    it('matches the existing or new-chat composer key', () => {
        expect(annotationOwner('project', 'chat', null)).toBe('chat');
        expect(annotationOwner('project', null, 'draft')).toBe('@new-chat:project:draft');
        expect(annotationOwner('project', null, null)).toBe('');
    });

    it.each(['annotation-project', 'sidebar:space'])(
        'persists a delayed screenshot and comment to the initiating draft in %s',
        async sidebarProjectId => {
            const projectId = 'annotation-project';
            const drafts = new NewChatDrafts(sidebarProjectId);
            const id = drafts.createOrOpen(null, null).id;
            const owner = annotationOwner(sidebarProjectId, null, id);
            const draftId = annotationOwner(projectId, null, id);
            const scope = { projectId, owner, draftId, tabId: 'tab' };
            const image = { id: 'image', name: 'shot.png', mediaType: 'image/png', size: 1 };
            let state: AnnotationDraftState = { revision: 0, annotations: [] };
            let release!: () => void;
            const acquired = new Promise<void>(resolve => {
                release = resolve;
            });
            const transport = {
                acquireAnnotationCapture: vi.fn(() => acquired),
                getAnnotationCapture: vi.fn().mockResolvedValueOnce(undefined).mockResolvedValue(image),
                uploadAnnotationImage: vi.fn().mockResolvedValue(image),
                getAnnotationDraftState: vi.fn(async () => state),
                replaceAnnotationDraftState: vi.fn(
                    async (_project, _owner, next: AnnotationDraftState) =>
                        (state = { ...next, revision: next.revision + 1 })
                ),
                releaseAnnotationCapture: vi.fn().mockResolvedValue(undefined),
            } as unknown as Transport;
            const document = { kind: 'opaque' as const, generation: '12345678-1234-4123-8123-123456789abc' };
            const pending = saveNewAnnotation(
                transport,
                scope,
                {
                    id: crypto.randomUUID(),
                    tabId: 'tab',
                    selection: {
                        sequence: 1,
                        page: { url: 'https://example.test', document, frame: document },
                        viewport: { width: 800, height: 600 },
                        target: { kind: 'regions', rects: [{ x: 1, y: 2, width: 3, height: 4 }] },
                        image: 'data:image/png;base64,AA==',
                    },
                },
                'Keep this in A'
            );
            await vi.waitFor(() => expect(annotationDraftOf(owner).annotationCaptures).toHaveLength(1));
            release();
            const saved = await pending;
            expect(annotationDraftOf(owner).annotations).toEqual([{ ...saved, owner: { projectId, draftId: owner } }]);
            expect(docMentions(drafts.get(id)!.doc).map(item => item.id)).toEqual(['annotation:' + saved.id]);
            expect(docMentions(draftOf('chat-other'))).toEqual([]);
            expect(annotationDraftOf('chat-other').annotations).toEqual([]);
            expect(transport.replaceAnnotationDraftState).toHaveBeenCalledWith(projectId, draftId, {
                revision: 0,
                annotations: [saved],
            });
            expect(saved.owner).toEqual({ projectId, draftId });
            expect(transport.uploadAnnotationImage).toHaveBeenCalledWith(
                projectId,
                draftId,
                saved.id,
                expect.any(File)
            );
            const retry = await saveNewAnnotation(
                transport,
                scope,
                {
                    id: saved.id,
                    tabId: 'tab',
                    selection: {
                        sequence: 1,
                        page: saved.page,
                        viewport: saved.viewport,
                        target: saved.target,
                        image: 'data:image/png;base64,AA==',
                    },
                },
                saved.comment
            );
            expect(retry).toEqual(saved);
            expect(docMentions(drafts.get(id)!.doc).map(item => item.id)).toEqual(['annotation:' + saved.id]);
            expect(transport.acquireAnnotationCapture).toHaveBeenCalledTimes(1);
            expect(transport.uploadAnnotationImage).toHaveBeenCalledTimes(1);
        }
    );

    it('reports a refused startup as a toast and never opens a persisted empty editor on repeated toggles', async () => {
        const report = vi.spyOn(toast, 'error').mockImplementation(() => undefined as never);
        let attempts = 0;
        const bridge = vi.fn(
            async (command: BrowserAnnotationCommand): Promise<BrowserAnnotationResult> =>
                command.type === 'start' ? { active: ++attempts > 1 } : { active: true }
        );
        const transport = {
            getAnnotationDraftState: vi.fn().mockResolvedValue({ revision: 0, annotations: [] }),
        } as unknown as Transport;
        function Panel() {
            const annotation = useBrowserAnnotations(bridge, transport, {
                owner: 'startup-chat',
                projectId: 'project',
                tabId: 'tab',
            });
            return (
                <>
                    {annotation.button}
                    {annotation.editor}
                </>
            );
        }
        const div = document.createElement('div');
        document.body.append(div);
        const root = createRoot(div);
        const settle = () => new Promise(resolve => setTimeout(resolve, 20));
        try {
            await act(async () => {
                root.render(<Panel />);
                await settle();
            });
            const toggle = async () =>
                act(async () => {
                    div.querySelector('button')!.click();
                    await settle();
                });
            await toggle();
            expect(div.querySelector('button')!.getAttribute('aria-pressed')).toBe('false');
            expect(report).toHaveBeenCalledWith({ message: 'Could not start browser comments' });
            expect(div.querySelector('textarea')).toBeNull();
            await toggle();
            expect(div.querySelector('button')!.getAttribute('aria-pressed')).toBe('true');
            expect(div.querySelector('textarea')).toBeNull();
            await toggle();
            await toggle();
            expect(div.querySelector('button')!.getAttribute('aria-pressed')).toBe('true');
            expect(div.querySelector('textarea')).toBeNull();
            expect(report).toHaveBeenCalledTimes(1);
        } finally {
            await act(async () => {
                root.unmount();
                await settle();
            });
            div.remove();
            report.mockRestore();
        }
    });

    it('stops the previous chat session before starting another and cleans up on unmount', async () => {
        const commands: BrowserAnnotationCommand[] = [];
        let releasePoll: ((result: BrowserAnnotationResult) => void) | undefined;
        let delayed = false;
        const documentIdentity = { kind: 'opaque' as const, generation: '12345678-1234-4123-8123-123456789abc' };
        const bridge = vi.fn(async (command: BrowserAnnotationCommand): Promise<BrowserAnnotationResult> => {
            commands.push(command);
            if (command.type === 'poll' && command.owner === 'chat-one' && !delayed) {
                delayed = true;
                return new Promise(resolve => {
                    releasePoll = resolve;
                });
            }
            return { active: true };
        });
        const transport = {
            getAnnotationDraftState: vi.fn().mockResolvedValue({ revision: 0, annotations: [] }),
        } as unknown as Transport;
        function Panel({ owner }: { owner: string }) {
            const annotations = useBrowserAnnotations(bridge, transport, { owner, projectId: 'project', tabId: 'tab' });
            return (
                <>
                    {annotations.button}
                    {annotations.editor}
                </>
            );
        }
        const div = document.createElement('div');
        document.body.append(div);
        const root = createRoot(div);
        const settle = () => new Promise(resolve => setTimeout(resolve, 10));
        try {
            await act(async () => {
                root.render(<Panel owner="chat-one" />);
                await settle();
            });
            await act(async () => {
                div.querySelector('button')!.click();
                await settle();
            });
            expect(div.querySelector('button')!.getAttribute('aria-pressed')).toBe('true');
            await act(async () => {
                root.render(<Panel owner="chat-two" />);
                await settle();
            });
            expect(releasePoll).toBeDefined();
            await act(async () => {
                releasePoll!({
                    active: true,
                    selection: {
                        sequence: 1,
                        page: { url: 'https://example.test', document: documentIdentity, frame: documentIdentity },
                        viewport: { width: 400, height: 300 },
                        target: { kind: 'regions', rects: [{ x: 10, y: 20, width: 30, height: 40 }] },
                        image: 'data:image/png;base64,AA==',
                    },
                });
                await settle();
            });
            expect(annotationDraftOf('chat-one').annotationEdit).toEqual({ text: '' });
            expect(annotationDraftOf('chat-two').annotationEdit).toBeUndefined();
            expect(div.querySelector('textarea')).toBeNull();
            const stop = commands.findIndex(command => command.type === 'stop' && command.owner === 'chat-one');
            const start = commands.findIndex(command => command.type === 'start' && command.owner === 'chat-two');
            expect(stop).toBeGreaterThanOrEqual(0);
            expect(start).toBeGreaterThan(stop);
            await act(async () => {
                root.render(<Panel owner="chat-one" />);
                await settle();
            });
            expect(div.querySelector('textarea')).toBeNull();
            expect(commands.filter(command => command.type === 'start').map(command => command.owner)).toEqual([
                'chat-one',
                'chat-two',
                'chat-one',
            ]);
        } finally {
            await act(async () => {
                root.unmount();
                await settle();
            });
            div.remove();
        }
        expect(commands.at(-1)).toMatchObject({ type: 'stop', owner: 'chat-one', tabId: 'tab' });
    });
    it('routes pushed captures to the initiating chat without renderer polling or duplicate delivery', async () => {
        let listener: ((event: BrowserAnnotationEvent) => void) | undefined;
        const unsubscribe = vi.fn(() => {
            listener = undefined;
        });
        const subscribe = vi.fn((next: (event: BrowserAnnotationEvent) => void) => {
            listener = next;
            return unsubscribe;
        });
        let position: BrowserAnnotationResult['position'];
        const bridge = vi.fn(
            async (command: BrowserAnnotationCommand): Promise<BrowserAnnotationResult> =>
                command.type === 'position' ? { active: true, position } : { active: true }
        );
        const transport = {
            getAnnotationDraftState: vi.fn().mockResolvedValue({ revision: 0, annotations: [] }),
        } as unknown as Transport;
        const doc = { kind: 'opaque' as const, generation: '12345678-1234-4123-8123-123456789abc' };
        const selection = {
            annotationId: crypto.randomUUID(),
            sequence: 1,
            target: { kind: 'regions' as const, rects: [{ x: 10, y: 20, width: 30, height: 40 }] },
            viewport: { width: 400, height: 300 },
            page: { url: 'https://example.test', document: doc, frame: doc },
            image: 'data:image/png;base64,AA==',
        };
        const event: BrowserAnnotationEvent = {
            owner: 'push-chat-a',
            tabId: 'tab',
            result: { active: true, selection },
        };
        function Panel({ owner }: { owner: string }) {
            const annotation = useBrowserAnnotations(
                bridge,
                transport,
                { owner, projectId: 'project', tabId: 'tab' },
                undefined,
                subscribe,
                { x: 0, y: 0, width: 400, height: 300 }
            );
            return (
                <>
                    {annotation.button}
                    {annotation.editor}
                </>
            );
        }
        const div = document.createElement('div');
        document.body.append(div);
        const root = createRoot(div);
        const settle = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms));
        try {
            await act(async () => {
                root.render(<Panel owner="push-chat-a" />);
                await settle();
            });
            await act(async () => {
                div.querySelector('button')!.click();
                await settle();
            });
            const oldSession = bridge.mock.calls.find(([command]) => command.type === 'start')![0];
            if (oldSession.type === 'start') event.sessionId = oldSession.sessionId;
            await act(async () => {
                root.render(<Panel owner="push-chat-b" />);
                await settle();
            });
            await act(async () => {
                listener!(event);
                await settle();
            });
            expect(annotationDraftOf('push-chat-a').annotationEdit).toEqual({ text: '' });
            expect(annotationDraftOf('push-chat-b').annotationEdit).toBeUndefined();
            expect(div.querySelector('textarea')).toBeNull();
            await act(async () => {
                root.render(<Panel owner="push-chat-a" />);
                await settle();
            });
            expect(div.querySelector('textarea')).toBeNull();
            const fresh = bridge.mock.calls
                .filter(([command]) => command.type === 'start' && command.owner === 'push-chat-a')
                .at(-1)![0];
            const freshEvent = { ...event, sessionId: fresh.type === 'start' ? fresh.sessionId : undefined };
            await act(async () => {
                listener!({ ...event, result: { active: false, reason: 'unavailable' } });
                await settle();
            });
            expect(div.querySelector('button')!.getAttribute('aria-pressed')).toBe('true');
            expect(div.querySelector('textarea')).toBeNull();
            await act(async () => {
                listener!({ ...freshEvent, result: { selection: { ...selection, sequence: 2 } } });
                await settle();
            });
            expect(div.querySelector('textarea')).not.toBeNull();
            await act(async () => {
                const input = div.querySelector('textarea')!;
                Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
                    input,
                    'Keep this text'
                );
                input.dispatchEvent(new Event('input', { bubbles: true }));
                await settle();
            });
            await act(async () => {
                listener!({ ...freshEvent, result: { outsideClick: true } });
                await settle();
            });
            expect(div.querySelector('textarea')?.value).toBe('Keep this text');
            await act(async () => {
                position = null;
                await settle(160);
            });
            expect(div.querySelector('textarea')).toBeNull();
            await act(async () => {
                position = { x: 120, y: 50, viewport: selection.viewport };
                await settle(160);
            });
            expect(div.querySelector('textarea')?.value).toBe('Keep this text');
            expect(div.querySelector('img')).toBeNull();
            await act(async () => {
                div.querySelector('textarea')!.dispatchEvent(
                    new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
                );
                await settle();
            });
            expect(div.querySelector('textarea')).toBeNull();
            // The same event, arriving out of order after cancellation, cannot recreate the draft.
            await act(async () => {
                listener!(event);
                await settle(180);
            });
            expect(annotationDraftOf('push-chat-a').annotationEdit).toBeUndefined();
            expect(div.querySelector('textarea')).toBeNull();
            expect(bridge.mock.calls.some(([command]) => command.type === 'poll')).toBe(false);
            expect(subscribe).toHaveBeenCalledTimes(1);
        } finally {
            await act(async () => {
                root.unmount();
                await settle();
            });
            div.remove();
        }
        expect(unsubscribe).toHaveBeenCalledTimes(1);
    });

    it('shows saved comment text only while hovering its marker', async () => {
        const owner = 'hover-preview-chat';
        const identity = { kind: 'opaque' as const, generation: '12345678-1234-4123-8123-123456789abc' };
        const item: AnnotationDraftState['annotations'][number] = {
            version: 1,
            id: 'hover',
            owner: { projectId: 'project', draftId: owner },
            comment: 'Private preview text',
            page: { url: 'https://example.test', document: identity, frame: identity },
            viewport: { width: 400, height: 300 },
            target: { kind: 'element', rect: { x: 10, y: 10, width: 10, height: 10 } },
            screenshotId: 'image',
        };
        let listener: ((event: BrowserAnnotationEvent) => void) | undefined;
        const subscribe = (next: typeof listener) => {
            listener = next;
            return () => {
                listener = undefined;
            };
        };
        const transport = {
            getAnnotationDraftState: vi.fn(async () => ({ revision: 1, annotations: [item] })),
        } as unknown as Transport;
        const bridge = vi.fn(async () => ({ active: true }));
        const div = document.createElement('div');
        document.body.append(div);
        const root = createRoot(div);
        function Panel() {
            const comments = useBrowserAnnotations(
                bridge,
                transport,
                { owner, projectId: 'project', tabId: 'tab' },
                undefined,
                subscribe,
                { x: 0, y: 0, width: 400, height: 300 }
            );
            return (
                <>
                    {comments.button}
                    {comments.preview}
                </>
            );
        }
        try {
            await act(async () => root.render(<Panel />));
            await act(async () => div.querySelector('button')!.click());
            await act(async () => {
                listener!({
                    owner,
                    tabId: 'tab',
                    result: { markerHover: { id: item.id, position: { x: 30, y: 40, viewport: item.viewport } } },
                });
            });
            await act(async () => new Promise(resolve => setTimeout(resolve, 250)));
            expect(div.querySelector('[role="tooltip"]')?.textContent).toBe(item.comment);
            expect(div.querySelector('textarea')).toBeNull();
            await act(async () => listener!({ owner, tabId: 'tab', result: { markerHover: null } }));
            expect(div.querySelector('[role="tooltip"]')).toBeNull();
        } finally {
            await act(async () => root.unmount());
            div.remove();
        }
    });

    it('counts saved comments and discards only the comments of the matching draft', async () => {
        const owner = 'footer-comments-chat';
        const identity = { kind: 'opaque' as const, generation: '12345678-1234-4123-8123-123456789abc' };
        const annotation: AnnotationDraftState['annotations'][number] = {
            version: 1,
            id: 'footer',
            owner: { projectId: 'project', draftId: owner },
            comment: 'A comment',
            page: { url: 'https://example.test', document: identity, frame: identity },
            viewport: { width: 400, height: 300 },
            target: { kind: 'element', rect: { x: 10, y: 10, width: 10, height: 10 } },
            screenshotId: 'image',
        };
        const transport = {
            getAnnotationDraftState: vi.fn(async () => ({ revision: 3, annotations: [annotation] })),
            replaceAnnotationDraftState: vi.fn(async () => ({ revision: 4, annotations: [] })),
        } as unknown as Transport;
        const send = vi.fn();
        const bridge = vi.fn(async () => ({ active: true }));
        const div = document.createElement('div');
        document.body.append(div);
        const root = createRoot(div);
        function Panel() {
            useRegisterDraftSender(owner, send);
            return useBrowserAnnotations(bridge, transport, { owner, projectId: 'project', tabId: 'tab' }).footer;
        }
        try {
            await act(async () => root.render(<Panel />));
            expect(div.textContent).toContain('1 comment');
            saveDraft(owner, {
                type: 'doc',
                content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Keep words' }] }],
            });
            addAnnotationReference(owner, annotation);
            await act(async () =>
                [...div.querySelectorAll('button')].find(button => button.textContent === 'Send')!.click()
            );
            expect(send).toHaveBeenCalledOnce();
            await act(async () =>
                [...div.querySelectorAll('button')].find(button => button.textContent === 'Discard')!.click()
            );
            expect(transport.replaceAnnotationDraftState).toHaveBeenCalledWith('project', owner, {
                revision: 3,
                annotations: [],
            });
            expect(annotationDraftOf(owner).annotations).toEqual([]);
            expect(div.querySelector('[aria-label="Browser comment actions"]')).toBeNull();
            expect(docMentions(draftOf(owner))).toEqual([]);
            expect(JSON.stringify(draftOf(owner))).toContain('Keep words');
        } finally {
            await act(async () => root.unmount());
            div.remove();
        }
    });

    it('opens a saved marker, edits and deletes through the accessible editor at the displayed revision', async () => {
        const owner = 'edit-annotation-chat';
        const identity = { kind: 'opaque' as const, generation: '12345678-1234-4123-8123-123456789abc' };
        let state: AnnotationDraftState = {
            revision: 1,
            annotations: [
                {
                    version: 1,
                    id: 'saved',
                    owner: { projectId: 'project', draftId: owner },
                    comment: 'Original',
                    page: { url: 'https://example.test', document: identity, frame: identity },
                    viewport: { width: 400, height: 300 },
                    target: { kind: 'element', rect: { x: 10, y: 10, width: 10, height: 10 } },
                    screenshotId: 'image',
                },
            ],
        };
        let markerPending = true;
        const bridge = vi.fn(async (command: BrowserAnnotationCommand): Promise<BrowserAnnotationResult> => {
            if (command.type === 'poll' && markerPending) {
                markerPending = false;
                return { active: true, markerId: 'saved' };
            }
            return { active: true };
        });
        const replace = vi.fn(async (_project, _owner, next: AnnotationDraftState) => {
            expect(next.revision).toBe(state.revision);
            state = { ...next, revision: next.revision + 1 };
            return state;
        });
        const transport = {
            getAnnotationDraftState: vi.fn(async () => state),
            replaceAnnotationDraftState: replace,
        } as unknown as Transport;
        function Panel() {
            const annotation = useBrowserAnnotations(bridge, transport, { owner, projectId: 'project', tabId: 'tab' });
            return (
                <>
                    {annotation.button}
                    {annotation.editor}
                </>
            );
        }
        const div = document.createElement('div');
        document.body.append(div);
        const root = createRoot(div);
        const settle = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms));
        const press = async (label: string) => {
            await act(async () => {
                const button = [...div.querySelectorAll('button')].find(
                    b => b.textContent === label || b.getAttribute('aria-label') === label
                );
                expect(button).toBeDefined();
                button!.click();
                await settle();
            });
        };
        try {
            await act(async () => {
                root.render(<Panel />);
                await settle();
            });
            await press('Browser comments');
            addAnnotationReference(owner, state.annotations[0]!);
            expect(div.querySelector('textarea')?.value).toBe('Original');
            expect(div.querySelector('img')).toBeNull();
            await act(async () => {
                const input = div.querySelector('textarea')!;
                const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
                setter.call(input, 'Edited');
                input.dispatchEvent(new Event('input', { bubbles: true }));
                await settle();
            });
            expect(annotationDraftOf(owner).annotationEdit?.text).toBe('Edited');
            await press('Save comment');
            expect(state.annotations[0]?.comment).toBe('Edited');
            expect(state.annotations[0]?.screenshotId).toBe('image');
            expect(div.querySelector('textarea')).toBeNull();
            markerPending = true;
            await act(async () => {
                await settle(200);
            });
            expect(div.querySelector('textarea')?.value).toBe('Edited');
            await press('Remove comment');
            expect(state.annotations).toEqual([]);
            expect(docMentions(draftOf(owner))).toEqual([]);
            expect(replace).toHaveBeenCalledTimes(2);
        } finally {
            await act(async () => {
                root.unmount();
                await settle();
            });
            div.remove();
        }
    });
});

describe('changing the selection of a browser comment', () => {
    afterEach(() => localStorage.clear());
    const identity = { kind: 'opaque' as const, generation: '12345678-1234-4123-8123-123456789abc' };
    const page = { url: 'https://example.test', document: identity, frame: identity };
    const stored = (owner: string, id: string, screenshotId: string): AnnotationDraftState['annotations'][number] => ({
        version: 1,
        id,
        owner: { projectId: 'project', draftId: owner },
        comment: 'Original',
        page,
        viewport: { width: 400, height: 300 },
        target: { kind: 'element', rect: { x: 10, y: 10, width: 10, height: 10 } },
        screenshotId,
    });

    it('does not show another chat’s comments in a stale new-chat draft', async () => {
        const { id } = new NewChatDrafts('sidebar').createOrOpen(null, null);
        const owner = annotationOwner('sidebar', null, id);
        const draftId = annotationOwner('project', null, id);
        const transport = {
            getAnnotationDraftState: async () => ({
                revision: 3,
                annotations: [stored('other-chat', 'comment', 'image')],
                boundChatId: 'other-chat',
            }),
        } as unknown as Transport;
        const bridge = async () => ({ active: true });
        function Panel() {
            const annotation = useBrowserAnnotations(bridge, transport, {
                owner,
                projectId: 'project',
                draftId,
                tabId: 'tab',
            });
            return (
                <>
                    {annotation.button}
                    {annotation.footer}
                </>
            );
        }
        const div = document.createElement('div');
        document.body.append(div);
        const root = createRoot(div);
        try {
            await act(async () => root.render(<Panel />));
            expect(div.querySelector('button')?.disabled).toBe(true);
            expect(annotationDraftOf(owner).annotations).toEqual([]);
        } finally {
            await act(async () => root.unmount());
            div.remove();
        }
    });

    const moved = (sequence: number, annotationId: string) => ({
        sequence,
        annotationId,
        retarget: true,
        pin: { x: 70, y: 90, viewport: { width: 400, height: 300 } },
        target: { kind: 'regions' as const, rects: [{ x: 30, y: 40, width: 40, height: 50 }] },
        viewport: { width: 400, height: 300 },
        page,
        image: 'data:image/png;base64,AA==',
    });
    function daemon(owner: string) {
        const other = stored(owner, 'other', 'other-image');
        const state = { current: { revision: 4, annotations: [stored(owner, 'saved', 'old-image'), other] } };
        const uploaded = { id: 'new-image', name: 'browser-comment.png', mediaType: 'image/png', size: 1 };
        const pins = new Set<string>();
        const transport = {
            getAnnotationDraftState: vi.fn(async () => state.current),
            replaceAnnotationDraftState: vi.fn(async (_project, _owner, next: AnnotationDraftState) => {
                if (next.revision !== state.current.revision) throw new Error('Draft changed');
                state.current = { ...next, revision: next.revision + 1 };
                return state.current;
            }),
            acquireAnnotationCapture: vi.fn(async () => undefined),
            getAnnotationCapture: vi.fn(async (_project, _owner, pin: string) => (pins.has(pin) ? uploaded : null)),
            uploadAnnotationImage: vi.fn(async (_project, _owner, pin: string) => {
                pins.add(pin);
                return uploaded;
            }),
            releaseAnnotationCapture: vi.fn(async () => undefined),
        };
        return { state, other, transport, typed: transport as unknown as Transport };
    }

    it('replaces the stored selection, screenshot and text of one saved comment in a single revision', async () => {
        const owner = 'retarget-save-unit';
        const { state, other, transport, typed } = daemon(owner);
        const change: Retarget = { id: 'saved', tabId: 'tab', selection: moved(7, 'saved') };
        const next = await saveChangedAnnotation(
            typed,
            { projectId: 'project', owner },
            state.current,
            change,
            ' Kept '
        );
        expect(transport.replaceAnnotationDraftState).toHaveBeenCalledOnce();
        expect(next.annotations).toEqual([
            { ...stored(owner, 'saved', 'new-image'), comment: 'Kept', target: change.selection.target },
            other,
        ]);
        expect(transport.uploadAnnotationImage).toHaveBeenCalledWith('project', owner, change.pin, expect.any(File));
        expect(transport.releaseAnnotationCapture).toHaveBeenCalledWith('project', owner, change.pin);
        expect(annotationDraftOf(owner).annotationCaptures ?? []).toEqual([]);
    });

    it('keeps the previous evidence on a refused save and releases only the unused upload', async () => {
        const owner = 'retarget-conflict-unit';
        const { state, transport, typed } = daemon(owner);
        const displayed = state.current;
        state.current = { ...state.current, revision: 5 };
        const change: { id: string; tabId: string; selection: ReturnType<typeof moved>; pin?: string } = {
            id: 'saved',
            tabId: 'tab',
            selection: moved(7, 'saved'),
        };
        await expect(
            saveChangedAnnotation(typed, { projectId: 'project', owner }, displayed, change, 'Kept')
        ).rejects.toThrow('Draft changed');
        expect(state.current.annotations[0]?.screenshotId).toBe('old-image');
        expect(transport.releaseAnnotationCapture).toHaveBeenCalledWith('project', owner, expect.any(String), true);
        expect(change.pin).toBeUndefined();

        // A lost reply after the daemon applied it is a success, and nothing is released as unused.
        transport.releaseAnnotationCapture.mockClear();
        const applied = transport.replaceAnnotationDraftState.getMockImplementation()!;
        transport.replaceAnnotationDraftState.mockImplementationOnce(async (...args) => {
            await applied(...args);
            throw new Error('Connection lost');
        });
        const next = await saveChangedAnnotation(typed, { projectId: 'project', owner }, state.current, change, 'Kept');
        expect(next.annotations[0]?.screenshotId).toBe('new-image');
        expect(transport.releaseAnnotationCapture).not.toHaveBeenCalledWith('project', owner, expect.any(String), true);

        // When the outcome cannot be read, the pinned upload is kept for a retry with the same image.
        const unknown = { id: 'saved', tabId: 'tab', selection: moved(8, 'saved') } as typeof change;
        transport.replaceAnnotationDraftState.mockRejectedValueOnce(new Error('Connection lost'));
        transport.getAnnotationDraftState.mockRejectedValueOnce(new Error('Connection lost'));
        transport.releaseAnnotationCapture.mockClear();
        await expect(
            saveChangedAnnotation(typed, { projectId: 'project', owner }, state.current, unknown, 'Kept')
        ).rejects.toThrow('Connection lost');
        expect(unknown.pin).toBeDefined();
        expect(transport.releaseAnnotationCapture).not.toHaveBeenCalled();
        expect(annotationDraftOf(owner).annotationCaptures).toContain(unknown.pin);
    });

    it('keeps the editor and its text while a saved comment is retargeted, then saves or cancels it', async () => {
        const owner = 'retarget-save-hook';
        const { state, transport, typed } = daemon(owner);
        let listener: ((event: BrowserAnnotationEvent) => void) | undefined;
        const subscribe = (next: (event: BrowserAnnotationEvent) => void) => {
            listener = next;
            return () => {
                listener = undefined;
            };
        };
        const bridge = vi.fn(
            async (_command: BrowserAnnotationCommand): Promise<BrowserAnnotationResult> => ({
                active: true,
            })
        );
        function Panel() {
            const annotation = useBrowserAnnotations(
                bridge,
                typed,
                { owner, projectId: 'project', tabId: 'tab' },
                undefined,
                subscribe,
                { x: 0, y: 0, width: 400, height: 300 }
            );
            return (
                <>
                    {annotation.button}
                    {annotation.editor}
                </>
            );
        }
        const div = document.createElement('div');
        document.body.append(div);
        const root = createRoot(div);
        const settle = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms));
        const push = async (result: BrowserAnnotationResult) =>
            act(async () => {
                listener!({ owner, tabId: 'tab', result });
                await settle();
            });
        const type = async (text: string) =>
            act(async () => {
                const input = div.querySelector('textarea')!;
                Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text);
                input.dispatchEvent(new Event('input', { bubbles: true }));
                await settle();
            });
        const commands = (type: string) => bridge.mock.calls.map(([command]) => command).filter(c => c.type === type);
        try {
            await act(async () => {
                root.render(<Panel />);
                await settle();
            });
            await act(async () => {
                div.querySelector('button')!.click();
                await settle();
            });
            await push({ active: true, markerId: 'saved' });
            expect(commands('editor').at(-1)).toMatchObject({ annotationId: 'saved' });
            await type('Edited text');
            const editor = div.querySelector('textarea');
            await push({ active: true, selection: moved(5, 'saved') });
            expect(div.querySelector('textarea')).toBe(editor);
            expect(div.querySelector('textarea')?.value).toBe('Edited text');
            // A retarget for some other comment is refused and returns the page to the accepted selection.
            await push({ active: true, selection: moved(6, 'other') });
            expect(commands('select').at(-1)).toEqual({ type: 'select', owner, tabId: 'tab', sequence: 5 });
            // A changed selection alone makes the draft dirty: the first outside click only warns.
            await type('Original');
            await push({ outsideClick: true });
            expect(div.querySelector('textarea')?.value).toBe('Original');
            await type('Edited text');
            await act(async () => {
                [...div.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === 'Save comment')!.click();
                await settle(60);
            });
            expect(state.current.revision).toBe(5);
            expect(state.current.annotations[0]).toMatchObject({
                id: 'saved',
                comment: 'Edited text',
                screenshotId: 'new-image',
                target: moved(5, 'saved').target,
            });
            expect(state.current.annotations[1]?.screenshotId).toBe('other-image');
            expect(commands('markers')).toContainEqual(expect.objectContaining({ sequence: 5, annotationId: 'saved' }));
            expect(div.querySelector('textarea')).toBeNull();

            // Cancel keeps the stored evidence.
            await push({ active: true, markerId: 'saved' });
            await push({ active: true, selection: moved(9, 'saved') });
            await act(async () => {
                div.querySelector('textarea')!.dispatchEvent(
                    new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
                );
                await settle();
            });
            expect(div.querySelector('textarea')).toBeNull();
            expect(transport.replaceAnnotationDraftState).toHaveBeenCalledOnce();
            expect(state.current.annotations[0]?.target).toEqual(moved(5, 'saved').target);
            // Reopening starts from the stored selection, not the cancelled one.
            await push({ active: true, markerId: 'saved' });
            await act(async () => {
                [...div.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === 'Save comment')!.click();
                await settle(60);
            });
            expect(transport.uploadAnnotationImage).toHaveBeenCalledOnce();
            expect(state.current.annotations[0]?.screenshotId).toBe('new-image');
        } finally {
            await act(async () => {
                root.unmount();
                await settle();
            });
            div.remove();
        }
    });

    it('moves a new comment to its changed selection before it is saved', async () => {
        const owner = 'retarget-new-hook';
        const { state, typed } = daemon(owner);
        state.current = { revision: 0, annotations: [] };
        let listener: ((event: BrowserAnnotationEvent) => void) | undefined;
        const subscribe = (next: (event: BrowserAnnotationEvent) => void) => {
            listener = next;
            return () => {
                listener = undefined;
            };
        };
        const bridge = vi.fn(
            async (_command: BrowserAnnotationCommand): Promise<BrowserAnnotationResult> => ({
                active: true,
            })
        );
        function Panel() {
            const annotation = useBrowserAnnotations(
                bridge,
                typed,
                { owner, projectId: 'project', tabId: 'tab' },
                undefined,
                subscribe,
                { x: 0, y: 0, width: 400, height: 300 }
            );
            return (
                <>
                    {annotation.button}
                    {annotation.editor}
                </>
            );
        }
        const div = document.createElement('div');
        document.body.append(div);
        const root = createRoot(div);
        const settle = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms));
        const push = async (result: BrowserAnnotationResult) =>
            act(async () => {
                listener!({ owner, tabId: 'tab', result });
                await settle();
            });
        const id = crypto.randomUUID();
        try {
            await act(async () => {
                root.render(<Panel />);
                await settle();
            });
            await act(async () => {
                div.querySelector('button')!.click();
                await settle();
            });
            const { retarget: _first, ...first } = moved(1, id);
            await push({ active: true, selection: { ...first, target: stored(owner, id, 'x').target } });
            await act(async () => {
                const input = div.querySelector('textarea')!;
                Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'New one');
                input.dispatchEvent(new Event('input', { bubbles: true }));
                await settle();
            });
            await push({ active: true, selection: moved(2, id) });
            expect(
                bridge.mock.calls.map(([command]) => command).filter(command => command.type === 'bind')
            ).toContainEqual({ type: 'bind', owner, tabId: 'tab', annotationId: id, sequence: 2 });
            expect(div.querySelector('textarea')?.value).toBe('New one');
            await act(async () => {
                [...div.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === 'Save comment')!.click();
                await settle(60);
            });
            expect(state.current.annotations).toEqual([
                expect.objectContaining({ id, comment: 'New one', target: moved(2, id).target }),
            ]);
        } finally {
            await act(async () => {
                root.unmount();
                await settle();
            });
            div.remove();
        }
    });
});

describe('browser comment card', () => {
    it('shakes only when a new warning arrives, not when the card mounts', async () => {
        const div = document.createElement('div');
        document.body.append(div);
        const root = createRoot(div);
        const animate = vi.spyOn(Element.prototype, 'animate');
        const originalMatchMedia = window.matchMedia.bind(window);
        const media = vi.spyOn(window, 'matchMedia').mockImplementation(query => {
            const result = originalMatchMedia(query);
            if (query === '(prefers-reduced-motion: reduce)')
                Object.defineProperty(result, 'matches', { value: false });
            return result;
        });
        const model = {
            id: 'comment',
            text: 'Comment',
            editing: false,
            pending: false,
            canSave: true,
            dark: false,
            maxHeight: 132,
        };
        const render = (warning: number) =>
            act(() => root.render(<AnnotationComposerCard model={{ ...model, warning }} onAction={() => {}} />));
        try {
            await render(1);
            expect(animate).not.toHaveBeenCalled();
            await render(2);
            expect(animate).toHaveBeenCalledTimes(1);
            await render(2);
            expect(animate).toHaveBeenCalledTimes(1);
        } finally {
            await act(() => root.unmount());
            animate.mockRestore();
            media.mockRestore();
            div.remove();
        }
    });

    it('saves on Enter, leaves Shift+Enter and composition alone, and disables empty saves', async () => {
        const div = document.createElement('div');
        document.body.append(div);
        const root = createRoot(div);
        const onAction = vi.fn();
        const model = {
            id: 'comment',
            text: 'Comment',
            editing: false,
            pending: false,
            canSave: true,
            dark: false,
            maxHeight: 132,
        };
        const render = (overrides = {}) =>
            act(() => root.render(<AnnotationComposerCard model={{ ...model, ...overrides }} onAction={onAction} />));
        const key = async (options: KeyboardEventInit) => {
            const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...options });
            await act(() => div.querySelector('textarea')!.dispatchEvent(event));
            return event.defaultPrevented;
        };
        try {
            await render();
            expect(div.querySelector('[data-multiline]')).toBeNull();
            expect(div.querySelectorAll('button')).toHaveLength(1);
            expect(await key({ shiftKey: true })).toBe(false);
            expect(await key({ isComposing: true })).toBe(false);
            expect(onAction).not.toHaveBeenCalled();
            expect(await key({})).toBe(true);
            expect(onAction).toHaveBeenCalledExactlyOnceWith({ type: 'save' });
            onAction.mockClear();
            await render({ text: '   ' });
            expect(await key({})).toBe(true);
            await render({ canSave: false });
            expect(await key({})).toBe(true);
            expect(onAction).not.toHaveBeenCalled();
            await render({ text: 'First\nSecond' });
            expect(div.querySelector('[data-multiline]')).not.toBeNull();
            expect(div.querySelectorAll('button')).toHaveLength(1);
            await render({ editing: true });
            expect(div.querySelector('[data-multiline]')).not.toBeNull();
            expect(
                [...div.querySelectorAll('button')].map(
                    button => button.getAttribute('aria-label') ?? button.textContent
                )
            ).toEqual(['Remove comment', 'Cancel', 'Save comment']);
            await act(() => div.querySelectorAll('button')[1]!.click());
            expect(onAction).toHaveBeenCalledExactlyOnceWith({ type: 'cancel' });
        } finally {
            await act(() => root.unmount());
            div.remove();
        }
    });
});
