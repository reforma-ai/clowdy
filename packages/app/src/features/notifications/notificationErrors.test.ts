// @vitest-environment happy-dom

import { toast } from '@clowdy/components/Toast';
import { expect, it, vi } from 'vitest';

import { reportNotificationFailure } from './notificationErrors';

vi.mock('@clowdy/components/Toast', () => ({ toast: { warning: vi.fn(), error: vi.fn() } }));

it('waits until the user returns before showing an operating system failure', () => {
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    reportNotificationFailure();
    expect(toast.warning).not.toHaveBeenCalled();
    focus.mockReturnValue(true);
    window.dispatchEvent(new Event('focus'));
    expect(toast.warning).toHaveBeenCalledOnce();
    reportNotificationFailure();
    expect(toast.warning).toHaveBeenCalledOnce();
    focus.mockRestore();
});

it('reports each failed notification test with an in-app error', async () => {
    const { reportTestNotificationFailure } = await import('./notificationErrors');
    const error = vi.spyOn(toast, 'error').mockReturnValue('test');
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    reportTestNotificationFailure();
    reportTestNotificationFailure();
    expect(error).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining('system notification settings') })
    );
    focus.mockRestore();
    error.mockRestore();
});
