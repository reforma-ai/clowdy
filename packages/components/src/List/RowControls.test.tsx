// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { RowControls } from './RowControls';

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
