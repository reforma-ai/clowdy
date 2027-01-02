// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import styles from '../../shared/ComposerButtonRing.module.css';
import { ComposerSend, type ComposerSendProps } from './ComposerSend';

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
        const ring = container.querySelector(`.${styles.ring}`);
        expect(ring).not.toBeNull();
        expect(container.querySelector('button')).toBe(button);
        await act(async () => button.click());
        expect(onSend).not.toHaveBeenCalled();

        await draw({ canSend: false, running: true, isPending: true });
        expect(container.querySelector(`.${styles.ring}`)).toBe(ring);
        await draw({ canSend: false, running: true });
        expect(container.querySelector('button')).toBe(button);
        expect(button.getAttribute('aria-label')).toBe('Stop');
        expect(container.querySelector(`.${styles.ring}`)).toBe(ring);
        await act(async () => button.click());
        expect(onStop).toHaveBeenCalledOnce();

        await draw({ canSend: false, running: true, isStopping: true });
        expect(container.querySelector(`.${styles.ring}`)).toBe(ring);
        await act(async () => button.click());
        expect(onStop).toHaveBeenCalledOnce();

        await draw({ canSend: false });
        expect(container.querySelector(`.${styles.ring}`)).toBeNull();
        expect(button.disabled).toBe(true);
    } finally {
        act(() => root.unmount());
        container.remove();
    }
});

it('omits the redundant tooltip when the button shows its label text', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
        await act(async () =>
            root.render(
                <ComposerSend
                    canSend
                    showLabel
                    label="Open chat"
                    running={false}
                    isStopping={false}
                    onSend={vi.fn()}
                    onStop={vi.fn()}
                />
            )
        );
        const button = container.querySelector('button')!;
        expect(button.textContent).toBe('Open chat');
        expect(button.getAttribute('aria-describedby')).toBeNull();
    } finally {
        act(() => root.unmount());
        container.remove();
    }
});
