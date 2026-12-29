// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { Dialog } from '../Modal';
import { Z_INDEX } from '../modals/layers';
import { Popover } from './Popover';

let root: Root;
beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(() => {
    act(() => root.unmount());
    document.body.replaceChildren();
});

async function layerIn(zIndex?: number) {
    await act(async () =>
        root.render(
            <Dialog isOpen zIndex={zIndex} onOpenChange={() => undefined}>
                <Popover isOpen triggerRef={{ current: document.body }} className="under-test">
                    List
                </Popover>
            </Dialog>
        )
    );
    await act(async () => undefined);
    return document.querySelector<HTMLElement>('.under-test')!.style.getPropertyValue('--z-popover');
}

it('opens over a dialog that is above popovers', async () => {
    expect(Number(await layerIn(Z_INDEX.confirm))).toBeGreaterThan(Z_INDEX.confirm);
});

it('keeps its own layer over an ordinary dialog', async () => {
    expect(await layerIn()).toBe('');
});
