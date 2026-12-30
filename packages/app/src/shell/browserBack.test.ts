// @vitest-environment happy-dom
import { addBackLayer, BACK_LAYER_SETTLE_MS } from '@clowdy/lib/backLayers';
import { makeAutoObservable } from 'mobx';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { dispatchNativeBack } from '../platform/mobileHooks';
import { connectBrowserBack } from './browserBack';

/** A browser's list of entries: going through it tells the page later, as a browser does. */
class Entries {
    states: unknown[] = [{ router: 'kept' }];
    at = 0;
    left = false;

    get state() {
        return this.states[this.at];
    }
    pushState(state: unknown) {
        this.states = [...this.states.slice(0, this.at + 1), state];
        this.at++;
    }
    back() {
        this.go(-1);
    }
    go(by: number) {
        setTimeout(() => {
            if (this.at + by < 0) {
                this.left = true;
                return;
            }
            this.at = Math.min(this.states.length - 1, this.at + by);
            window.dispatchEvent(new PopStateEvent('popstate', { state: this.state }));
        }, 5);
    }
}

/** The places of the app, as a number of steps from the first. */
class Places {
    backSteps = 0;
    ahead = 0;

    constructor() {
        makeAutoObservable(this);
    }
    get canGoForward() {
        return this.ahead > 0;
    }
    visit() {
        this.backSteps++;
        this.ahead = 0;
    }
    back() {
        if (this.backSteps === 0) return;
        this.backSteps--;
        this.ahead++;
    }
    forward() {
        this.backSteps++;
        this.ahead--;
    }
}

let browser: Entries;
let places: Places;
let disconnect: () => void;
let removers: Array<() => void>;
const settle = (ms = 100) => vi.advanceTimersByTimeAsync(ms);
/** The person's own Back: with nothing between two of them, the second does not wait for the app. */
const pressBack = () => {
    browser.go(-1);
    return settle(10);
};
/** Something open over the page that closes when asked. */
const open = (onBack: () => void = () => {}) => {
    const remove = addBackLayer(() => {
        remove();
        onBack();
    });
    removers.push(remove);
    return remove;
};

beforeEach(() => {
    vi.useFakeTimers();
    browser = new Entries();
    places = new Places();
    removers = [];
    vi.stubGlobal('history', browser);
    disconnect = connectBrowserBack(places);
});

afterEach(() => {
    disconnect();
    for (const remove of removers) remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

it('takes one step inside the app for each Back, also when they come one after another, and then leaves', async () => {
    places.visit();
    await settle();
    places.visit();
    await settle();
    const closed = vi.fn();
    open(closed);
    await settle();
    expect(browser.at).toBe(3);

    await pressBack();
    expect([closed.mock.calls.length, places.backSteps]).toEqual([1, 2]);
    await pressBack();
    await pressBack();
    expect([places.backSteps, browser.left]).toEqual([0, false]);
    await pressBack();
    expect(browser.left).toBe(true);
});

it('adds no entry on the way back, since Chrome skips one that no press made', async () => {
    places.visit();
    places.visit();
    await settle();
    const push = vi.spyOn(browser, 'pushState');

    await pressBack();
    await settle();

    expect(push).not.toHaveBeenCalled();
    expect(browser.at).toBe(1);
});

it('drops the entry of what was closed by other means', async () => {
    const close = open();
    await settle();
    expect(browser.at).toBe(1);

    close();
    await settle();

    expect([browser.at, places.backSteps]).toEqual([0, 0]);
});

it('keeps one entry when a menu closes for the dialog it opens', async () => {
    const close = open();
    await settle();
    const go = vi.spyOn(browser, 'go');

    close();
    await settle(20);
    open();
    await settle();

    expect(go).not.toHaveBeenCalled();
    expect(browser.at).toBe(1);
});

it('counts again what did not close when asked', async () => {
    const asked = vi.fn();
    removers.push(addBackLayer(asked));
    await settle();

    await pressBack();
    expect(asked).toHaveBeenCalledTimes(1);
    await settle(BACK_LAYER_SETTLE_MS + 100);
    expect(browser.at).toBe(1);

    await pressBack();
    expect(asked).toHaveBeenCalledTimes(2);
});

it('goes forward again with the browser', async () => {
    places.visit();
    await settle();
    await pressBack();
    await settle();

    browser.go(1);
    await settle();

    expect([places.backSteps, browser.at]).toEqual([1, 1]);
});

it('does not reopen what was closed when the browser goes forward to its entry', async () => {
    open()();
    open();
    await settle();
    await pressBack();
    await settle();

    browser.go(1);
    await settle();

    expect([places.backSteps, browser.at]).toEqual([0, 0]);
});

it('starts from the entry a reload left it on, with nothing open', async () => {
    disconnect();
    browser.states = [{}, { clowdyDepth: 1 }, { clowdyDepth: 2 }];
    browser.at = 2;
    disconnect = connectBrowserBack(places);
    await settle();

    expect(browser.at).toBe(0);
});

it('keeps what the router has in its entry', async () => {
    places.visit();
    await settle();

    expect(browser.state).toEqual({ router: 'kept', clowdyDepth: 1 });
});

it('takes one step for each hardware Back, through the entry of the browser, and refuses when none is left', async () => {
    places.visit();
    await settle();
    const closed = vi.fn();
    open(closed);
    await settle();
    expect(browser.at).toBe(2);

    expect(dispatchNativeBack()).toBe(true);
    await settle();
    expect([closed.mock.calls.length, places.backSteps, browser.at]).toEqual([1, 1, 1]);

    expect(dispatchNativeBack()).toBe(true);
    await settle();
    expect([places.backSteps, browser.at]).toEqual([0, 0]);

    expect(dispatchNativeBack()).toBe(false);
    expect(browser.left).toBe(false);
});

it('takes a step that has no entry of the browser yet, on a hardware Back', async () => {
    const closed = vi.fn();
    open(closed);

    expect(dispatchNativeBack()).toBe(true);
    await settle();
    expect([closed.mock.calls.length, browser.at, browser.left]).toEqual([1, 0, false]);

    places.visit();
    expect(dispatchNativeBack()).toBe(true);
    await settle();
    expect([places.backSteps, browser.at]).toEqual([0, 0]);
});

it('leaves hardware Back to the shell once disconnected', () => {
    places.visit();
    disconnect();

    expect(dispatchNativeBack()).toBe(false);
});
