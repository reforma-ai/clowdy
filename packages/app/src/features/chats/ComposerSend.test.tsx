// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { ComposerSend, type ComposerSendProps } from './ComposerSend';
import styles from './ComposerSend.module.css';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('keeps the same button and ring from sending through running and stopping', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const onSend = vi.fn();
    const onStop = vi.fn();
    const draw = (props: Partial<ComposerSendProps> = {}) =>
        act(async () =>
            root.render(
                <ComposerSend canSend running={false} isStopping={false} onSend={onSend} onStop={onStop} {...props} />
            )
        );

    try {
        await draw();
        const button = container.querySelector('button')!;
        await draw({ isPending: true, blocked: true });
        const ring = container.querySelector(`.${styles.stopRing}`);
        expect(ring).not.toBeNull();
        expect(container.querySelector('button')).toBe(button);
        await act(async () => button.click());
        expect(onSend).not.toHaveBeenCalled();

        await draw({ canSend: false, running: true, isPending: true });
        expect(container.querySelector(`.${styles.stopRing}`)).toBe(ring);
        await draw({ canSend: false, running: true });
        expect(container.querySelector('button')).toBe(button);
        expect(button.getAttribute('aria-label')).toBe('Stop');
        expect(container.querySelector(`.${styles.stopRing}`)).toBe(ring);
        await act(async () => button.click());
        expect(onStop).toHaveBeenCalledOnce();

        await draw({ canSend: false, running: true, isStopping: true });
        expect(container.querySelector(`.${styles.stopRing}`)).toBe(ring);
        await act(async () => button.click());
        expect(onStop).toHaveBeenCalledOnce();

        await draw({ canSend: false });
        expect(container.querySelector(`.${styles.stopRing}`)).toBeNull();
        expect(button.disabled).toBe(true);
    } finally {
        act(() => root.unmount());
        container.remove();
    }
});
