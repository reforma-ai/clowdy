import './styles';
import { LocaleProvider, useAppLocale } from '@clowdy/i18n/react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';

import {
    AnnotationComposerCard,
    AnnotationFooterCard,
    AnnotationPreviewCard,
} from './features/browser/AnnotationComposerCard';
import { initLocale } from './locale';
import { startComposerRing } from './stream/composerRing';

import type { AnnotationSurfaceChildBridge, AnnotationSurfaceModel } from '../shared/annotationSurface';

const bridge = (window as unknown as { annotationSurface: AnnotationSurfaceChildBridge }).annotationSurface;
function App() {
    useAppLocale();
    const [model, setModel] = useState<AnnotationSurfaceModel>();
    const [text, setText] = useState('');
    const root = useRef<HTMLDivElement>(null);
    const current = useRef<string | undefined>(undefined);
    useEffect(() => {
        const receive = (next: AnnotationSurfaceModel | null) => {
            if (!next) {
                current.current = undefined;
                setModel(undefined);
                return;
            }
            document.documentElement.classList.toggle('dark', next.dark);
            if (current.current !== next.id) {
                current.current = next.id;
                setText(next.text);
            }
            setModel(next);
        };
        const off = bridge.onState(receive);
        void bridge.ready().then(value => {
            if (value) receive(value);
        });
        return off;
    }, []);
    useLayoutEffect(() => {
        if (!model || !root.current) return;
        const node = root.current;
        const report = () => {
            const height = node.getBoundingClientRect().height;
            if (height > 0) bridge.action(model.id, { type: 'size', height });
        };
        const observer = new ResizeObserver(report);
        observer.observe(node);
        report();
        return () => observer.disconnect();
    }, [model?.id, text, model?.status, model?.error, model?.maxHeight]);
    return model ? (
        <div ref={root}>
            {model.footer ? (
                <AnnotationFooterCard model={model} onAction={action => bridge.action(model.id, action)} />
            ) : model.preview ? (
                <AnnotationPreviewCard {...model} />
            ) : (
                <AnnotationComposerCard
                    key={model.id}
                    model={{ ...model, text }}
                    onAction={action => {
                        if (action.type === 'text') setText(action.text);
                        bridge.action(model.id, action);
                    }}
                />
            )}
        </div>
    ) : null;
}
startComposerRing();
document.documentElement.style.background = 'transparent';
void initLocale().then(() =>
    createRoot(document.getElementById('root')!).render(
        <LocaleProvider>
            <App />
        </LocaleProvider>
    )
);
