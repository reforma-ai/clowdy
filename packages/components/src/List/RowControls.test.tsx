// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { RowActionButton, RowControls } from './RowControls';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('keeps the pointer events of its controls from the row around it', async () => {
    const element = document.createElement('div');
    document.body.append(element);
    const root = createRoot(element);
    const row = vi.fn();
    await act(async () =>
        root.render(
            <div
                onClick={row}
                onPointerDown={row}
                onPointerUp={row}
                onKeyDown={row}
                onContextMenu={row}
                onPointerEnter={row}
            >
                <RowControls>
                    <button type="button">Own</button>
                </RowControls>
            </div>
        )
    );
    const button = element.querySelector('button')!;
    await act(async () => {
        for (const type of ['pointerdown', 'pointerup', 'click', 'keydown', 'contextmenu'])
            button.dispatchEvent(new Event(type, { bubbles: true, cancelable: true }));
    });
    expect(row).not.toHaveBeenCalled();
    await act(async () => root.unmount());
    element.remove();
});

it('lets a finger press its buttons, and keeps the release from the row', async () => {
    const element = document.createElement('div');
    document.body.append(element);
    const root = createRoot(element);
    const press = vi.fn();
    const row = vi.fn();
    await act(async () =>
        root.render(
            <div onPointerUp={row}>
                <RowControls>
                    <RowActionButton icon={<i />} label="New chat" onPress={press} />
                </RowControls>
            </div>
        )
    );
    const button = element.querySelector('button')!;
    const touch = {
        bubbles: true,
        cancelable: true,
        pointerId: 1,
        pointerType: 'touch',
        width: 20,
        height: 20,
        pressure: 0.5,
    };
    // A finger leaves the button as it lifts, between the release and the click.
    await act(async () => {
        button.dispatchEvent(new PointerEvent('pointerdown', touch));
        button.dispatchEvent(new PointerEvent('pointerup', touch));
        button.dispatchEvent(new PointerEvent('pointerout', touch));
        button.dispatchEvent(new PointerEvent('pointerleave', { ...touch, bubbles: false }));
        button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
    });
    expect(press).toHaveBeenCalledOnce();
    expect(row).not.toHaveBeenCalled();
    await act(async () => root.unmount());
    element.remove();
});
