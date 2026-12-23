import { useEffect, useRef } from 'react';

import type { RefObject } from 'react';

export interface CloseTarget {
    /** Return `false` to let an inner handler (such as `FileManagerView` when a file tab is open) claim `$mod+w`. */
    canClose?: () => boolean;
    close: () => void;
}

const targets = new WeakMap<Element, CloseTarget>();

/** Registers a DOM container as a `$mod+w` close target while mounted. Nested targets win over ancestors. */
export function registerCloseTarget(element: Element, target: CloseTarget): () => void {
    targets.set(element, target);

    return () => {
        if (targets.get(element) === target) targets.delete(element);
    };
}

/**
 * Registers `target` on `ref.current` while mounted, keeping the callbacks fresh without re-registering on every render.
 */
export function useCloseTarget(ref: RefObject<Element | null>, target: CloseTarget): void {
    const latest = useRef(target);

    latest.current = target;

    useEffect(() => {
        const element = ref.current;

        if (!element) return undefined;

        return registerCloseTarget(element, {
            canClose: () => latest.current.canClose?.() ?? true,
            close: () => latest.current.close(),
        });
    }, [ref]);
}

/**
 * Resolves the innermost `CloseTarget` containing `active`.
 * Returns `'passthrough'` when the innermost target declines (`canClose() === false`) so an inner DOM listener can handle `$mod+w`.
 */
export function resolveCloseTarget(active: Element | null): CloseTarget | 'passthrough' | undefined {
    for (let current = active; current; current = current.parentElement) {
        const target = targets.get(current);

        if (target) {
            return target.canClose?.() === false ? 'passthrough' : target;
        }
    }

    return undefined;
}
