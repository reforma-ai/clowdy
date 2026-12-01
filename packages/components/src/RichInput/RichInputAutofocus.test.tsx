// @vitest-environment happy-dom
import { act, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';

import { RichInput } from './RichInput';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('preserves focus moved while the editor is opening', async () => {
    const container = document.createElement('div');
    const target = document.createElement('button');
    document.body.append(container, target);
    const root = createRoot(container);
    function ImmediateFocus() {
        useLayoutEffect(() => {
            target.focus();
        }, []);
        return null;
    }

    await act(async () =>
        root.render(
            <>
                <RichInput autoFocus />
                <ImmediateFocus />
            </>
        )
    );
    expect(document.activeElement).toBe(target);
    act(() => root.unmount());
    container.remove();
    target.remove();
});

it('preserves a text selection started while the editor is opening', async () => {
    const container = document.createElement('div');
    const text = document.createTextNode('Selected message');
    const paragraph = document.createElement('p');
    paragraph.append(text);
    document.body.append(container, paragraph);
    const root = createRoot(container);
    function ImmediateSelection() {
        useLayoutEffect(() => {
            paragraph.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
            const range = document.createRange();
            range.setStart(text, 0);
            range.setEnd(text, 8);
            document.getSelection()!.removeAllRanges();
            document.getSelection()!.addRange(range);
        }, []);
        return null;
    }

    await act(async () =>
        root.render(
            <>
                <RichInput autoFocus />
                <ImmediateSelection />
            </>
        )
    );
    expect(document.getSelection()?.toString()).toBe('Selected');
    act(() => root.unmount());
    document.getSelection()?.removeAllRanges();
    container.remove();
    paragraph.remove();
});
