// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { ToastRegion, toast } from './Toast';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('shows a bar only while progress is measured and avoids repeating the title', async () => {
    const element = document.createElement('div');
    document.body.append(element);
    const root = createRoot(element);
    await act(async () => root.render(<ToastRegion />));
    let description = 'Creating pull request';
    let progress!: ReturnType<typeof toast.progress>;
    await act(async () => {
        progress = toast.progress({
            title: 'Creating pull request',
            total: 3,
            initialValue: null,
            format: () => description,
        });
    });
    expect(document.body.textContent?.match(/Creating pull request/g)).toHaveLength(1);
    const bar = () => document.body.querySelector('[role="progressbar"]');
    expect(bar()).toBeNull();
    description = 'Syncing changes';
    await act(async () => progress.update(1));
    expect(document.body.textContent).toContain('Syncing changes');
    expect(bar()?.getAttribute('aria-valuenow')).toBe('1');
    expect(bar()?.getAttribute('aria-valuemax')).toBe('3');
    description = 'Creating pull request';
    await act(async () => progress.update(null));
    expect(bar()).toBeNull();
    expect(document.body.textContent?.match(/Creating pull request/g)).toHaveLength(1);
    await act(async () => {
        progress.close();
        root.unmount();
    });
    element.remove();
});

it('uses one leading tile for messages, status, results, and progress', async () => {
    const element = document.createElement('div');
    document.body.append(element);
    const root = createRoot(element);
    await act(async () => root.render(<ToastRegion />));
    const icons = () => document.querySelectorAll('[data-toast-icon] svg').length;
    const keys: string[] = [];
    const OperationIcon = () => <svg data-operation-icon="" aria-hidden="true" />;

    await act(async () => void keys.push(toast.show({ message: 'Archived' })));
    await act(async () => void keys.push(toast.info({ message: 'Creating', spinner: true })));
    let progress!: ReturnType<typeof toast.progress>;
    await act(async () => {
        progress = toast.progress({ title: 'Uploading', total: 1 });
    });
    expect(icons()).toBe(2);
    expect(document.querySelectorAll('[data-toast-spinner]')).toHaveLength(1);
    expect(document.querySelectorAll('[role="progressbar"]')).toHaveLength(1);

    await act(async () => void keys.push(toast.error({ message: 'Failed' })));
    expect(icons()).toBe(3);

    let phase = 'Waiting in queue';
    let merge!: ReturnType<typeof toast.progress>;
    await act(async () => {
        merge = toast.progress({
            title: 'Merging branches',
            icon: OperationIcon,
            phase: () => phase,
        });
    });
    const operation = document.querySelector('[data-operation-icon]')?.closest('[data-toast]');
    expect(operation).toBeDefined();
    expect(operation?.querySelector('[data-toast-icon]')).not.toBeNull();
    expect(operation?.querySelector('[role="progressbar"]')).toBeNull();
    expect(operation?.querySelector('[data-toast-spinner]')).toBeNull();
    expect(operation?.textContent).toBe('Waiting in queue');

    phase = 'Merging branches';
    await act(async () => merge.update(null));
    expect(operation?.querySelector('[slot="title"]')?.textContent).toBe('Merging branches');

    await act(async () => {
        merge.close();
        progress.close();
        for (const key of keys) toast.queue.close(key);
    });
    act(() => root.unmount());
    element.remove();
});

it('shows a contextual icon and the action beside the close button', async () => {
    const element = document.createElement('div');
    document.body.append(element);
    const root = createRoot(element);
    const onPress = vi.fn();
    const Icon = () => <svg data-archive-icon="" aria-hidden="true" />;
    let key = '';
    try {
        await act(async () => root.render(<ToastRegion />));
        await act(async () => {
            key = toast.show({
                title: 'Archived chat',
                icon: Icon,
                action: { label: 'Undo', onPress },
            });
        });
        const item = document.body.querySelector('[data-toast]')!;
        expect(item.querySelector('[data-toast-icon] [data-archive-icon]')).not.toBeNull();
        const [undo, close] = item.querySelectorAll('button');
        expect(item.querySelector('[slot="title"]')?.textContent).toBe('Archived chat');
        expect(undo.textContent).toBe('Undo');
        expect(undo.parentElement?.nextElementSibling).toBe(close);
        await act(async () => undo.click());
        expect(onPress).toHaveBeenCalledOnce();
        expect(document.body.querySelector('[data-toast]')).toBeNull();
    } finally {
        await act(async () => {
            toast.queue.close(key);
            root.unmount();
        });
        element.remove();
    }
});

it('keeps a toast and its action available when opening its link', async () => {
    const element = document.createElement('div');
    document.body.append(element);
    const root = createRoot(element);
    const action = vi.fn();
    const href = 'https://example.com/changes';

    await act(async () => root.render(<ToastRegion />));
    let key = '';
    try {
        await act(async () => {
            key = toast.info({
                title: 'Update',
                actionLink: { label: 'Changes', href },
                action: { label: 'Apply', onPress: action },
            });
        });
        const link = document.querySelector<HTMLAnchorElement>(`a[href="${href}"]`)!;
        expect(link.target).toBe('_blank');
        link.addEventListener('click', event => event.preventDefault());
        await act(async () => link.click());
        expect(action).not.toHaveBeenCalled();

        const dialog = link.closest('[role="alertdialog"]')!;
        const button = Array.from(dialog.querySelectorAll('button')).find(button => button.textContent === 'Apply')!;
        await act(async () => button.click());
        expect(action).toHaveBeenCalledOnce();
        expect(link.isConnected).toBe(false);
    } finally {
        await act(async () => {
            toast.queue.close(key);
            root.unmount();
        });
        element.remove();
    }
});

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

it('dismisses a toast on a rightward trackpad gesture without opening it', async () => {
    const element = document.createElement('div');
    document.body.append(element);
    const root = createRoot(element);
    const open = vi.fn();
    await act(async () => root.render(<ToastRegion wheelInversion={() => true} />));
    await act(async () => {
        toast.info({ title: 'Swipe', press: { label: 'Open swipe', onPress: open }, timeout: 0 });
    });
    const target = document.querySelector<HTMLButtonElement>('button[aria-label="Open swipe"]')!;
    await act(async () => {
        target.dispatchEvent(new WheelEvent('wheel', { deltaX: -40, bubbles: true, cancelable: true }));
        target.dispatchEvent(new WheelEvent('wheel', { deltaX: -40, bubbles: true, cancelable: true }));
    });
    expect(document.querySelector('button[aria-label="Open swipe"]')).toBeNull();
    expect(open).not.toHaveBeenCalled();
    await act(async () => root.unmount());
    element.remove();
});

it('leaves a toast open during vertical and leftward scrolling', async () => {
    const element = document.createElement('div');
    document.body.append(element);
    const root = createRoot(element);
    await act(async () => root.render(<ToastRegion />));
    let key = '';
    await act(async () => {
        key = toast.info({ title: 'Scroll', press: { label: 'Open scroll', onPress: () => {} }, timeout: 0 });
    });
    const target = document.querySelector<HTMLButtonElement>('button[aria-label="Open scroll"]')!;
    await act(async () => {
        target.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, bubbles: true, cancelable: true }));
        target.dispatchEvent(new WheelEvent('wheel', { deltaX: 100, bubbles: true, cancelable: true }));
    });
    expect(document.querySelector('button[aria-label="Open scroll"]')).not.toBeNull();
    await act(async () => {
        toast.queue.close(key);
        root.unmount();
    });
    element.remove();
});

it('dismisses a toast on a rightward touch swipe without opening it', async () => {
    const element = document.createElement('div');
    document.body.append(element);
    const root = createRoot(element);
    const open = vi.fn();
    await act(async () => root.render(<ToastRegion />));
    await act(async () => {
        toast.info({ title: 'Touch', press: { label: 'Open touch', onPress: open }, timeout: 0 });
    });
    const target = document.querySelector<HTMLButtonElement>('button[aria-label="Open touch"]')!;
    const card = target.closest('[role="alertdialog"]') as HTMLElement;
    card.setPointerCapture = vi.fn();
    await act(async () => {
        target.dispatchEvent(
            new PointerEvent('pointerdown', {
                pointerType: 'touch',
                pointerId: 1,
                clientX: 10,
                clientY: 20,
                bubbles: true,
            })
        );
        target.dispatchEvent(
            new PointerEvent('pointermove', {
                pointerType: 'touch',
                pointerId: 1,
                clientX: 90,
                clientY: 22,
                bubbles: true,
            })
        );
        target.dispatchEvent(
            new PointerEvent('pointerup', {
                pointerType: 'touch',
                pointerId: 1,
                clientX: 90,
                clientY: 22,
                bubbles: true,
            })
        );
    });
    expect(document.querySelector('button[aria-label="Open touch"]')).toBeNull();
    expect(open).not.toHaveBeenCalled();
    await act(async () => root.unmount());
    element.remove();
});

it('dismisses a rightward trackpad gesture when macOS natural scrolling is disabled', async () => {
    const element = document.createElement('div');
    document.body.append(element);
    const root = createRoot(element);
    await act(async () => root.render(<ToastRegion wheelInversion={() => false} />));
    await act(async () => {
        toast.info({ title: 'Natural off', press: { label: 'Open natural off', onPress: () => {} }, timeout: 0 });
    });
    const target = document.querySelector<HTMLButtonElement>('button[aria-label="Open natural off"]')!;
    await act(async () => {
        target.dispatchEvent(new WheelEvent('wheel', { deltaX: 40, bubbles: true, cancelable: true }));
        target.dispatchEvent(new WheelEvent('wheel', { deltaX: 40, bubbles: true, cancelable: true }));
    });
    expect(document.querySelector('button[aria-label="Open natural off"]')).toBeNull();
    await act(async () => root.unmount());
    element.remove();
});

it('still opens on a new click after an incomplete touch swipe', async () => {
    const element = document.createElement('div');
    document.body.append(element);
    const root = createRoot(element);
    const open = vi.fn();
    await act(async () => root.render(<ToastRegion />));
    await act(async () => {
        toast.info({ title: 'Partial', press: { label: 'Open partial', onPress: open }, timeout: 0 });
    });
    const target = document.querySelector<HTMLButtonElement>('button[aria-label="Open partial"]')!;
    const card = target.closest('[role="alertdialog"]') as HTMLElement;
    card.setPointerCapture = vi.fn();
    await act(async () => {
        target.dispatchEvent(
            new PointerEvent('pointerdown', { pointerType: 'touch', pointerId: 1, clientX: 10, bubbles: true })
        );
        target.dispatchEvent(
            new PointerEvent('pointermove', { pointerType: 'touch', pointerId: 1, clientX: 30, bubbles: true })
        );
        target.dispatchEvent(
            new PointerEvent('pointerup', { pointerType: 'touch', pointerId: 1, clientX: 30, bubbles: true })
        );
        target.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'mouse', pointerId: 2, bubbles: true }));
        target.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    });
    expect(open).toHaveBeenCalledOnce();
    await act(async () => root.unmount());
    element.remove();
});

it('shows its source after the message as plain text', async () => {
    const element = document.createElement('div');
    document.body.append(element);
    const root = createRoot(element);
    await act(async () => root.render(<ToastRegion />));
    await act(async () => {
        toast.info({
            title: 'Example',
            message: 'Chat finished',
            source: { label: 'Clowdy', icon: <svg data-testid="icon" /> },
            timeout: 0,
        });
    });
    const toastNode = document.querySelector('[data-type="info"]')!;
    const text = toastNode.textContent ?? '';
    expect(text.indexOf('Clowdy')).toBeGreaterThanOrEqual(0);
    expect(text).toContain('ExampleChat finished in Clowdy');
    expect(toastNode.querySelector('[data-testid="icon"]')).not.toBeNull();
    // A toast is a non-modal alert dialog that the page tells from a dialog by this mark.
    expect(toastNode.getAttribute('role')).toBe('alertdialog');
    expect(toastNode.hasAttribute('data-toast')).toBe(true);
    await act(async () => root.unmount());
    element.remove();
});

it('keeps cancellable progress visible when swiped and lets Cancel stop it', async () => {
    const element = document.createElement('div');
    document.body.append(element);
    const root = createRoot(element);
    const cancel = vi.fn();
    await act(async () => root.render(<ToastRegion />));
    let progress!: ReturnType<typeof toast.progress>;
    await act(async () => {
        progress = toast.progress({
            title: 'Cloning',
            total: 100,
            initialValue: null,
            cancel: { label: 'Cancel', onPress: cancel },
        });
    });
    const card = document.querySelector<HTMLElement>('[data-toast]')!;
    await act(async () => {
        card.dispatchEvent(new WheelEvent('wheel', { deltaX: -100, deltaY: 0, bubbles: true }));
    });
    expect(document.querySelector('[data-toast]')).not.toBeNull();
    expect(card.querySelector('[aria-label="Close"]')).toBeNull();
    await act(async () => card.querySelector<HTMLButtonElement>('button')!.click());
    expect(cancel).toHaveBeenCalledOnce();
    await act(async () => progress.close());
    await act(async () => root.unmount());
    element.remove();
});

it('shows a spinner for ongoing work until the toast is closed', async () => {
    const element = document.createElement('div');
    document.body.append(element);
    const root = createRoot(element);
    await act(async () => root.render(<ToastRegion />));
    let key = '';
    await act(async () => {
        key = toast.queue.add({ title: 'Working', spinner: true });
    });
    expect(document.querySelector('[data-toast] [role="status"][aria-hidden="true"]')).not.toBeNull();
    await act(async () => toast.queue.close(key));
    expect(document.querySelector('[data-toast] [role="status"][aria-hidden="true"]')).toBeNull();
    await act(async () => root.unmount());
    element.remove();
});

it('keeps the toast of a state up with words that follow it, until the state is over', async () => {
    const element = document.createElement('div');
    document.body.append(element);
    const root = createRoot(element);
    await act(async () => root.render(<ToastRegion />));
    const texts = () => [...document.querySelectorAll('[data-toast-status]')].map(node => node.textContent);
    let status!: ReturnType<typeof toast.status>;

    await act(async () => {
        status = toast.status('Connecting to Docker');
    });
    const shown = document.querySelector('[data-toast-status]');
    expect(texts()).toEqual(['Connecting to Docker']);

    await act(async () => status.update('Syncing Docker'));
    expect(texts()).toEqual(['Syncing Docker']);
    expect(document.querySelector('[data-toast-status]')).toBe(shown);

    await act(async () => status.close());
    expect(texts()).toEqual([]);
    await act(async () => root.unmount());
    element.remove();
});

it('leaves on a swipe up from the top of the screen, and stays after a short one or at the bottom', async () => {
    const element = document.createElement('div');
    document.body.append(element);
    const root = createRoot(element);
    await act(async () => root.render(<ToastRegion />));
    const shown = () =>
        [...document.querySelectorAll<HTMLElement>('[data-toast]')].find(node => node.textContent === 'Swipe up');
    const swipeUp = async (distance: number, top: number) => {
        const card = shown()!;
        card.setPointerCapture = vi.fn();
        card.getBoundingClientRect = () => new DOMRect(0, top, 200, 36);
        const send = (type: string, clientY: number) =>
            card.dispatchEvent(
                new PointerEvent(type, { pointerType: 'touch', pointerId: 1, clientX: 50, clientY, bubbles: true })
            );

        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        await act(async () => {
            send('pointerdown', 100);
            send('pointermove', 100 - distance);
            send('pointerup', 100 - distance);
            vi.advanceTimersByTime(500);
        });
        vi.useRealTimers();
    };

    await act(async () => void toast.info({ title: 'Swipe up', timeout: 0 }));
    await swipeUp(12, 10);
    expect(shown()?.style.transform).toBe('');

    await swipeUp(60, window.innerHeight - 50);
    expect(shown()?.style.transform).toBe('');

    await swipeUp(60, 10);
    expect(shown()).toBeUndefined();
    await act(async () => root.unmount());
    element.remove();
});

it('styles cancel as a filled pill and marks live progress toasts for stable width', async () => {
    const element = document.createElement('div');
    document.body.append(element);
    const root = createRoot(element);
    const onCancel = vi.fn();
    await act(async () => root.render(<ToastRegion />));

    let live!: ReturnType<typeof toast.progress>;
    let steady!: ReturnType<typeof toast.progress>;
    let label = 'Starting the clone';
    await act(async () => {
        live = toast.progress({
            title: 'Cloning repository',
            phase: () => label,
            cancel: { label: 'Cancel', onPress: onCancel },
        });
        steady = toast.progress({ title: 'Updating server' });
    });

    const toasts = [...document.querySelectorAll<HTMLElement>('[data-toast]')];
    const liveToast = toasts.find(node => node.textContent?.includes('Starting the clone'))!;
    const steadyToast = toasts.find(node => node.textContent?.includes('Updating server'))!;
    const cancel = liveToast.querySelector<HTMLButtonElement>('button')!;
    expect(liveToast.hasAttribute('data-toast-live')).toBe(true);
    expect(steadyToast.hasAttribute('data-toast-live')).toBe(false);
    expect(cancel.textContent).toBe('Cancel');
    expect(cancel.dataset.variant).toBe('filled');
    expect(liveToast.querySelector('[slot="description"]')).toBeNull();

    label = 'Receiving objects 42%';
    await act(async () => live.update(null));
    expect(liveToast.querySelector('[slot="title"]')?.textContent).toBe('Receiving objects 42%');

    await act(async () => {
        live.close();
        steady.close();
        root.unmount();
    });
    element.remove();
});
