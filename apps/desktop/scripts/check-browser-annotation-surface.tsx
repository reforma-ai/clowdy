import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';

import { annotationComposerDock } from '../src/renderer/features/browser/browserAnnotationDock';
import { NativeSurface } from '../src/renderer/shared/NativeSurface';

import type { BrowserAnnotationPosition } from '../src/shared/browserAnnotation';

function Fixture() {
    const [text, setText] = useState('');
    const [shift, setShift] = useState(false);
    const [anchor, setAnchor] = useState<BrowserAnnotationPosition | null>({
        x: 170,
        y: 150,
        viewport: { width: 600, height: 400 },
    });
    useEffect(() => {
        const listener = (event: Event) => {
            const result = (event as CustomEvent).detail;
            if (result.shiftHeld !== undefined) setShift(result.shiftHeld);
            if ('position' in result) setAnchor(result.position);
        };
        window.addEventListener('annotation-test', listener);
        return () => window.removeEventListener('annotation-test', listener);
    }, []);
    const dock = annotationComposerDock({ x: 0, y: 40, width: 600, height: 400 }, anchor ?? undefined);
    return (
        <div id="composer" style={{ position: 'absolute', ...dock }}>
            <NativeSurface width={dock.width} coverBrowserOnFallback focusOnShow hidden={shift || anchor === null}>
                <textarea aria-label="Comment" rows={2} value={text} onChange={event => setText(event.target.value)} />
                <output>{text}</output>
            </NativeSurface>
        </div>
    );
}

createRoot(document.getElementById('root')!).render(<Fixture />);
