import { expect, it, vi } from 'vitest';

import { registerHaptics, triggerHaptic } from '../src/haptics';

it('does nothing until a device is registered, and again after it is taken away', () => {
    const tap = vi.fn();
    triggerHaptic('light');
    const unregister = registerHaptics(tap);
    triggerHaptic('medium');
    unregister();
    triggerHaptic('light');

    expect(tap.mock.calls).toEqual([['medium']]);
});

it('does not let a failing device break the gesture', () => {
    const unregister = registerHaptics(() => {
        throw new Error('No motor');
    });

    expect(() => triggerHaptic('light')).not.toThrow();
    unregister();
});
