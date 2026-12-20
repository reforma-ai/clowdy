import { observer } from 'mobx-react-lite';

import type { FunctionComponent } from 'react';

/** How many times each counted component's body ran since the last `resetRenderCounts`. */
export const renderCounts = new Map<string, number>();

export const resetRenderCounts = () => renderCounts.clear();

export const rendersOf = (name: string) => renderCounts.get(name) ?? 0;

/**
 * For render-count tests: the same component, counting each run of its body under `name`. The app's build wraps every component in `observer`
 * (a `memo` that also tracks the stores it reads), and the test build does not, so the stand-in is wrapped the same way: it re-renders when its
 * props change or a store it read changes, as in the app, and not because its parent did.
 */
export function counted<P extends object>(name: string, Component: FunctionComponent<P>): FunctionComponent<P> {
    const Counted = (props: P) => {
        renderCounts.set(name, rendersOf(name) + 1);

        return Component(props);
    };

    Counted.displayName = name;

    return observer(Counted) as FunctionComponent<P>;
}
