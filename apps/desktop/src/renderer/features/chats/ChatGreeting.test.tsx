// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { ChatGreeting } from './ChatGreeting';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
});

it.each([
    [new Date(2026, 11, 7, 9), 0.8, 'It’s Monday'],
    [new Date(2026, 11, 11, 9), 0.8, 'Happy Friday'],
    [new Date(2026, 11, 12, 9), 0.8, 'Easy Saturday'],
    [new Date(2026, 11, 13, 9), 0.8, 'Slow Sunday'],
    [new Date(2026, 11, 7, 9), 0.99, 'Morning!'],
    [new Date(2026, 11, 7, 14), 0.99, 'Good afternoon'],
    [new Date(2026, 11, 7, 20), 0.99, 'Evening!'],
    [new Date(2026, 11, 7, 2), 0.99, 'Still up?'],
])('chooses a greeting for the local day or time', (date, random, expected) => {
    vi.useFakeTimers();
    vi.setSystemTime(date);
    vi.spyOn(Math, 'random').mockReturnValue(random);
    const container = document.createElement('div');
    const root = createRoot(container);
    act(() => root.render(<ChatGreeting />));
    expect(container.textContent).toContain(expected);
    act(() => root.unmount());
});

it('keeps its greeting when the chat rerenders', () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    const container = document.createElement('div');
    const root = createRoot(container);
    act(() => root.render(<ChatGreeting />));
    const before = container.textContent;
    random.mockReturnValue(0.5);
    act(() => root.render(<ChatGreeting />));
    expect(container.textContent).toBe(before);
    act(() => root.unmount());
});
