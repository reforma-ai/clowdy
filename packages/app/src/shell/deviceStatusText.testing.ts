import { toast } from '@clowdy/components/Toast';
import { expect, vi } from 'vitest';

/** What the toast of a device that is not ready says, or `undefined` while there is none. */
export const deviceStatusText = (): string | undefined =>
    toast.queue.visibleToasts.find(({ content }) => content.status)?.content.status?.getSnapshot();

/** Waits for the toast to say `text`, or to be gone. It comes only when the wait lasts, and stays a moment once it did (`LOADING_DELAY_MS`, `MIN_SHOWN_MS`). */
export const deviceStatusBecomes = (text: string | undefined): Promise<void> =>
    vi.waitFor(() => expect(deviceStatusText()).toBe(text), { timeout: 4000 });
