// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { ToastRegion, toast } from './Toast';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('opens a pressable toast and keeps its close button independent', async () => {
    const element = document.createElement('div');
    document.body.append(element);
    const root = createRoot(element);
    const open = vi.fn();
    await act(async () => root.render(<ToastRegion />));
    await act(async () => {
        toast.info({ title: 'Example', press: { label: 'Open chat: Example', onPress: open }, timeout: 0 });
    });
    const target = document.querySelector<HTMLButtonElement>('button[aria-label="Open chat: Example"]');
    expect(target).not.toBeNull();
    await act(async () => target!.click());
    expect(open).toHaveBeenCalledOnce();
    await act(async () => {
        toast.info({ title: 'Example', press: { label: 'Open chat: Example', onPress: open }, timeout: 0 });
    });
    const close = document.querySelector<HTMLButtonElement>('button[aria-label="Close"]');
    expect(close).not.toBeNull();
    await act(async () => close!.click());
    expect(open).toHaveBeenCalledOnce();
    await act(async () => root.unmount());
    element.remove();
});
