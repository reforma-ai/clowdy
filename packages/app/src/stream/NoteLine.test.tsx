// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';

import { NoteLine } from './NoteLine';
import { autopilotLine } from './threadMessages';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('shows a background command as an expandable tool line', async () => {
    window.matchMedia = ((query: string) => ({
        matches: query.includes('reduce'),
        media: query,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
    })) as unknown as typeof window.matchMedia;
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const command = 'cd /a/very/long/path && bun run build';

    try {
        await act(async () => root.render(<NoteLine text={`Background command finished: ${command}`} at={0} />));
        const button = container.querySelector('button')!;
        expect(button.textContent).toContain('Background command finished');
        expect(button.querySelector('code')?.textContent).toBe(command);
        expect(container.querySelector('pre')).toBeNull();
        await act(async () => button.click());
        expect(container.querySelector('pre')?.textContent).toBe(`$ ${command}`);
    } finally {
        act(() => root.unmount());
        container.remove();
    }
});

it('says what Autopilot told the agent in one line that opens to its words', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
        const line = autopilotLine({ kind: 'autopilot', reason: { kind: 'tasks', keys: ['CLO-1', 'CLO-2'] } });
        await act(async () => root.render(<NoteLine text={line} at={0} details="Your tasks are still open." />));
        expect(container.textContent).toBe('Autopilot: continuing CLO-1, CLO-2');
        await act(async () => container.querySelector('button')!.click());
        expect(container.querySelector('pre')?.textContent).toBe('Your tasks are still open.');
    } finally {
        act(() => root.unmount());
    }
});

it('names why Autopilot wrote, also when an older device does not say', () => {
    const triage = { kind: 'triage', number: 7, provider: 'gitlab', conflicts: true, comments: false } as const;

    expect(autopilotLine({ kind: 'autopilot', reason: triage })).toBe('Autopilot: MR !7 has conflicts');
    expect(autopilotLine({ kind: 'autopilot' })).toBe('Autopilot: continuing the work');
});

it('keeps other system notes as plain lines', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
        await act(async () => root.render(<NoteLine text="Monitor ended: check" at={0} />));
        expect(container.textContent).toBe('Monitor ended: check');
        expect(container.querySelector('button')).toBeNull();
    } finally {
        act(() => root.unmount());
    }
});
