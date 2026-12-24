import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { showOutboxFailures } from './outboxNotices';

import type { OutboxFailure, OutboxOp } from './backendOutbox';

const outbox = vi.hoisted(() => ({ listener: undefined as ((failure: unknown) => void) | undefined }));
const toasts = vi.hoisted(() => ({ error: vi.fn() }));
const copy = vi.hoisted(() => vi.fn());

vi.mock('@clowdy/components/Toast', () => ({ toast: toasts }));
vi.mock('@clowdy/components/CopyButton', () => ({ copyWithFeedback: copy }));
vi.mock('./backendOutbox', () => ({
    onOutboxFailure: (listener: (failure: unknown) => void) => {
        outbox.listener = listener;

        return () => (outbox.listener = undefined);
    },
}));

const failure = (subject: string, text?: string, dropped: OutboxOp[] = []): OutboxFailure => ({
    op: { subject, ...(text && { text }) } as OutboxOp,
    message: 'The task was deleted',
    status: 404,
    dropped,
});

let stop: () => void;

beforeEach(() => {
    vi.useFakeTimers();
    toasts.error.mockReset();
    stop = showOutboxFailures();
});

afterEach(() => {
    stop();
    vi.useRealTimers();
});

it('names the one change that was refused and why', () => {
    outbox.listener!(failure('Fix the login'));
    vi.advanceTimersByTime(1000);

    expect(toasts.error).toHaveBeenCalledTimes(1);
    expect(toasts.error.mock.calls[0]![0]).toMatchObject({ message: 'The task was deleted' });
    expect(toasts.error.mock.calls[0]![0].title).toContain('Fix the login');
    expect(toasts.error.mock.calls[0]![0].action).toBeUndefined();
});

it('makes one toast of refusals that come together, and gives back every text the person wrote', () => {
    outbox.listener!(failure('WEB-1', 'First', [{ subject: 'WEB-1', text: 'Second' } as OutboxOp]));
    outbox.listener!(failure('WEB-2'));
    vi.advanceTimersByTime(1000);

    expect(toasts.error).toHaveBeenCalledTimes(1);

    const [sent] = toasts.error.mock.calls[0]!;

    expect(sent.title).toContain('3');
    sent.action.onPress();
    expect(copy.mock.calls[0]![0]).toBe('First\n\nSecond');
});
