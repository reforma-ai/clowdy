import { useEffect, useRef } from 'react';

/**
 * What is open over a page and goes away before the page does when the person goes back: a dialog, a menu, a page of Settings, a file over its tree. Whoever opens one adds a layer,
 * and the last one added is the first to go. The web app ties them to Back of the browser and of the phone (`shell/browserBack.ts` of `@clowdy/app`); elsewhere nothing reads them.
 */
interface BackLayer {
    onBack: () => void;
    /** It was asked to go. It keeps its place, for when it stays after all. */
    closing: boolean;
}

/** How long a layer that was asked to go may take. One that is still open then (it asks first, or work runs in it) counts again. */
export const BACK_LAYER_SETTLE_MS = 300;

let layers: readonly BackLayer[] = [];
const listeners = new Set<() => void>();

function setLayers(next: readonly BackLayer[]): void {
    layers = next;
    for (const listener of [...listeners]) listener();
}

/** Adds a layer over the ones that are open. Returns what takes it away, for when it closes by any other means. */
export function addBackLayer(onBack: () => void): () => void {
    const layer: BackLayer = { onBack, closing: false };

    setLayers([...layers, layer]);
    return () => {
        if (layers.includes(layer)) setLayers(layers.filter(other => other !== layer));
    };
}

/** How many layers are open. */
export function backLayerCount(): number {
    return layers.filter(layer => !layer.closing).length;
}

/** Closes the top layer. It stops counting at once, so a second step back in a row reaches the one under it. Returns whether there was one. */
export function closeTopBackLayer(): boolean {
    const top = layers.findLast(layer => !layer.closing);
    if (!top) return false;

    top.closing = true;
    setTimeout(() => {
        top.closing = false;
        if (layers.includes(top)) setLayers([...layers]);
    }, BACK_LAYER_SETTLE_MS);
    top.onBack();
    return true;
}

/** Calls back when a layer comes or goes. Returns what stops it. */
export function watchBackLayers(listener: () => void): () => void {
    listeners.add(listener);
    return () => void listeners.delete(listener);
}

/**
 * Keeps a layer for each step the person went into a view that has steps of its own: `depth` is how deep the view is now, and `onBack` takes it one step up. The depth the view was
 * opened at is not counted, so going back from a page that was opened directly leaves the view, to where the person came from.
 */
export function useBackSteps(depth: number, onBack: () => void): void {
    const floor = useRef(depth);
    const latest = useRef(onBack);
    const steps = useRef<Array<() => void>>([]);

    useEffect(() => {
        latest.current = onBack;
    });

    useEffect(() => {
        floor.current = Math.min(floor.current, depth);
        const wanted = depth - floor.current;

        while (steps.current.length > wanted) steps.current.pop()!();
        while (steps.current.length < wanted) steps.current.push(addBackLayer(() => latest.current()));
    }, [depth]);

    useEffect(
        () => () => {
            for (const remove of steps.current.splice(0)) remove();
        },
        []
    );
}

/** Keeps a layer while `open`: going back calls `onBack`, which is to close it. */
export function useBackLayer(open: boolean, onBack: () => void): void {
    const latest = useRef(onBack);

    useEffect(() => {
        latest.current = onBack;
    });

    useEffect(() => (open ? addBackLayer(() => latest.current()) : undefined), [open]);
}
