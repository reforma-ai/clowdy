import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { useRef } from 'react';

import {
    DrawerPullVelocity,
    finishDrawerDrag,
    resetDrawerDrag,
    shouldCloseDrawerPull,
    updateDrawerDrag,
} from '../drawerPull';
import styles from '../styles/Modal.module.css';

import type { PointerEvent } from 'react';
import type { ModalInstance } from '../typings';

/** A finger that moved less than this (px) tapped. */
const TAP_SLOP = 6;

/** Stands over the window, on the page behind, providing a direct mouse and touch pull target in addition to body swipes. */
export const DrawerHandle = observer(({ modal }: { modal: ModalInstance }) => {
    const gesture = useRef<{
        pointer: number;
        start: number;
        distance: number;
        velocity: DrawerPullVelocity;
    } | null>(null);
    const moved = useRef(false);
    if (!modal.isDrawer) return null;

    const reset = () => {
        gesture.current = null;
        resetDrawerDrag(modal);
    };
    const end = (event: PointerEvent<HTMLButtonElement>) => {
        const drag = gesture.current;
        if (!drag || drag.pointer !== event.pointerId) return;
        gesture.current = null;
        finishDrawerDrag(modal, shouldCloseDrawerPull(drag.distance, drag.velocity.get(event.timeStamp)));
    };

    return (
        <button
            type="button"
            className={styles.handle}
            data-modal-drawer-handle
            aria-label={m.common_close()}
            disabled={!modal.dismissable || modal.disabled}
            onClick={event => {
                // The click that ends a pull is not a tap. A key has no pointer to have moved.
                // The handle is outside the window, so a tap on it is an outside click.
                if (event.detail === 0 || (!moved.current && modal.currentOptions.clickOut)) {
                    modal.dismissFromCloseButton();
                }
            }}
            onPointerDown={event => {
                moved.current = false;
                if (event.button !== 0 || !modal.dismissable || modal.disabled) return;
                const velocity = new DrawerPullVelocity();
                velocity.reset(event.timeStamp, 0);
                gesture.current = { pointer: event.pointerId, start: event.clientY, distance: 0, velocity };
                event.currentTarget.setPointerCapture?.(event.pointerId);
            }}
            onPointerMove={event => {
                const drag = gesture.current;
                if (!drag || drag.pointer !== event.pointerId) return;
                moved.current ||= Math.abs(event.clientY - drag.start) > TAP_SLOP;
                drag.distance = Math.max(0, event.clientY - drag.start);
                drag.velocity.push(event.timeStamp, drag.distance);
                updateDrawerDrag(modal, drag.distance);
            }}
            onPointerUp={end}
            onPointerCancel={reset}
        />
    );
});
