import type { NativeScrollSnapshot } from '../shared/bridge';

/** Do not apply the inversion of an unrelated native scroll to this DOM wheel event. */
export function toastWheelInversion(event: WheelEvent, snapshot?: NativeScrollSnapshot | null): boolean | undefined {
    const record = snapshot?.last;
    if (
        record?.kind !== 'scroll' ||
        !Number.isFinite(event.clientX) ||
        !Number.isFinite(event.clientY) ||
        !record.precise ||
        Math.abs(record.x - event.clientX) > 8 ||
        Math.abs(record.y - event.clientY) > 8 ||
        Math.sign(record.deltaX) !== Math.sign(event.deltaX)
    )
        return undefined;
    return record.directionInverted;
}
