import { backLayerCount, closeTopBackLayer, watchBackLayers } from '@clowdy/lib/backLayers';
import { reaction } from 'mobx';

import { registerNativeBackHandler } from '../platform/mobileHooks';

import type { NavHistory } from '../stores';

/** Where the browser's entry stands: how many steps back inside the app are under it. */
const DEPTH_KEY = 'clowdyDepth';

/** How long the app may take to settle after a press: a menu that closes for the dialog it opens is one step for another, not one back and one forward. */
const SETTLE_MS = 50;

/** How long the browser may take to reach an entry. It says nothing when there was no entry to go to. */
const TRAVEL_MS = 1000;

function depthOfEntry(): number {
    const depth: unknown = (window.history.state as Record<string, unknown> | null)?.[DEPTH_KEY];
    return typeof depth === 'number' ? depth : 0;
}

/**
 * Makes Back of the browser, and the gesture of a phone, go back inside the app: first what is open over the page (`backLayers`), then the places the window showed (`NavHistory`).
 * With nothing left it leaves the app, as Back does anywhere.
 *
 * The browser gets one entry for each step there is to take, added while the press that made the step still counts: Chrome skips, on Back, an entry whose page went on by itself.
 * So the entries are not put back after each step, which would make the second Back in a row leave the app. A step that goes away by other means (a dialog closed by its
 * cross) takes its entry with it. The hardware Back button of a native shell takes the same steps (`dispatchNativeBack`). Returns what unties the two.
 */
export function connectBrowserBack(
    history: Pick<NavHistory, 'back' | 'forward' | 'backSteps' | 'canGoForward'>
): () => void {
    let depth = depthOfEntry();
    /** The browser is on its way to an entry this asked for. It tells when it is there. */
    let travelling = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let arrival: ReturnType<typeof setTimeout> | undefined;

    const steps = () => backLayerCount() + history.backSteps;

    const settle = () => {
        if (travelling) return;

        const wanted = steps();
        if (wanted < depth) {
            travelling = true;
            arrival = setTimeout(() => {
                travelling = false;
                depth = depthOfEntry();
            }, TRAVEL_MS);
            window.history.go(wanted - depth);
            return;
        }
        while (depth < wanted) {
            depth++;
            // What the router keeps in its entry stays: the address is the same.
            window.history.pushState({ ...window.history.state, [DEPTH_KEY]: depth }, '');
        }
    };
    const settleSoon = () => {
        clearTimeout(timer);
        timer = setTimeout(settle, SETTLE_MS);
    };

    const onPopState = () => {
        const from = depth;
        depth = depthOfEntry();

        if (travelling) {
            travelling = false;
            clearTimeout(arrival);
        } else if (depth < from) {
            for (let step = depth; step < from; step++) if (!closeTopBackLayer()) history.back();
        } else if (backLayerCount() === 0) {
            for (let step = from; step < depth && history.canGoForward; step++) history.forward();
        }
        settleSoon();
    };

    /** Goes through the browser's entry when the step has one, so `onPopState` alone takes the step and none is taken twice. */
    const onNativeBack = () => {
        if (steps() === 0) return false;

        if (depth > 0) window.history.back();
        else if (!closeTopBackLayer()) history.back();
        return true;
    };

    window.addEventListener('popstate', onPopState);
    const stopNativeBack = registerNativeBackHandler(onNativeBack);
    const stopLayers = watchBackLayers(settleSoon);
    const stopHistory = reaction(() => history.backSteps, settleSoon);
    settleSoon();

    return () => {
        clearTimeout(timer);
        clearTimeout(arrival);
        window.removeEventListener('popstate', onPopState);
        stopNativeBack();
        stopLayers();
        stopHistory();
    };
}
