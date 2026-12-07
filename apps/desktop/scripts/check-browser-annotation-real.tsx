import '../src/renderer/styles';
import { ToastRegion } from '@clowdy/components/Toast';
import { useState } from 'react';
import { createRoot } from 'react-dom/client';

import { useBrowserAnnotations } from '../src/renderer/features/browser/BrowserAnnotations';

import type { AnnotationDraftState, Transport } from '../src/renderer/daemon/transport';
import type {
    BrowserAnnotationCommand,
    BrowserAnnotationEvent,
    BrowserAnnotationResult,
} from '../src/shared/browserAnnotation';

const fixture = (
    window as unknown as {
        fixture: { command: (command: BrowserAnnotationCommand) => Promise<BrowserAnnotationResult> };
    }
).fixture;
const state = new Map<string, AnnotationDraftState>();
const read = (owner: string) => state.get(owner) ?? { revision: 0, annotations: [] };
const image = { id: 'fixture-image', name: 'fixture.png', mediaType: 'image/png', size: 1 };
const transport = {
    getAnnotationDraftState: async (_project: string, owner: string) => read(owner),
    replaceAnnotationDraftState: async (_project: string, owner: string, next: AnnotationDraftState) => {
        const value = { ...next, revision: next.revision + 1 };
        state.set(owner, value);
        return value;
    },
    acquireAnnotationCapture: async () => undefined,
    getAnnotationCapture: async () => image,
    releaseAnnotationCapture: async () => undefined,
} as unknown as Transport;
const subscribe = (listener: (event: BrowserAnnotationEvent) => void) => {
    const receive = (event: Event) => listener((event as CustomEvent).detail);
    window.addEventListener('annotation-real', receive);
    return () => window.removeEventListener('annotation-real', receive);
};
function Fixture() {
    const [owner, setOwner] = useState('fixture-chat');
    const [height, setHeight] = useState(360);
    const [showFooter, setShowFooter] = useState(false);
    const annotation = useBrowserAnnotations(
        fixture.command,
        transport,
        { owner, projectId: 'fixture-project', tabId: 'fixture-tab' },
        undefined,
        subscribe,
        { x: 0, y: 0, width: 600, height }
    );
    return (
        <>
            <div style={{ height: 40, display: 'flex', alignItems: 'center', gap: 8 }}>
                <span>Browser</span>
                {annotation.button}
                <button
                    type="button"
                    onClick={() => setOwner(owner === 'fixture-chat' ? 'other-chat' : 'fixture-chat')}
                >
                    Switch chat
                </button>
                <button type="button" onClick={() => setHeight(value => (value === 130 ? 360 : 130))}>
                    Short page
                </button>
                <button type="button" onClick={() => setShowFooter(true)}>
                    Show footer
                </button>
            </div>
            <div id="real-page" style={{ position: 'relative', height, width: 600 }}>
                {showFooter && annotation.footer}
                {annotation.preview}
                {annotation.editor}
            </div>
            <ToastRegion />
        </>
    );
}
createRoot(document.getElementById('root')!).render(<Fixture />);
