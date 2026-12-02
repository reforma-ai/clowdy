// @vitest-environment happy-dom
import { expect, it } from 'vitest';

import { toastWheelInversion } from './toastWheelInversion';

import type { NativeScrollSnapshot } from '../shared/bridge';

it('uses the matching trackpad event and ignores unrelated or legacy snapshots', () => {
    const event = { deltaX: 15, clientX: 40, clientY: 30 } as WheelEvent;
    const snapshot: NativeScrollSnapshot = {
        sequence: 1,
        gesture: 1,
        active: true,
        origin: { x: 40, y: 30 },
        last: {
            kind: 'scroll',
            sequence: 1,
            phase: 1,
            momentumPhase: 0,
            deltaX: 15,
            deltaY: 0,
            x: 40,
            y: 30,
            timestamp: 10,
            precise: true,
            directionInverted: false,
        },
    };
    expect(toastWheelInversion(event, snapshot)).toBe(false);
    expect(toastWheelInversion({ deltaX: -15, clientX: 40, clientY: 30 } as WheelEvent, snapshot)).toBeUndefined();
    expect(toastWheelInversion({ deltaX: 15, clientX: 100, clientY: 30 } as WheelEvent, snapshot)).toBeUndefined();
    expect(toastWheelInversion(event, null)).toBeUndefined();
    if (snapshot.last?.kind === 'scroll') delete snapshot.last.directionInverted;
    expect(toastWheelInversion(event, snapshot)).toBeUndefined();
});
