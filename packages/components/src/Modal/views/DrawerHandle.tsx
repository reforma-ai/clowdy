import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { useRef } from 'react';

import styles from '../styles/Modal.module.css';

import type { PointerEvent } from 'react';
import type { ModalInstance } from '../typings';

/** A pull this long (px) closes the drawer once the finger lifts. */
const CLOSE_DISTANCE = 64;
/** A finger that moved less than this (px) tapped. */
const TAP_SLOP = 6;

/** Stands over the window, on the page behind. Only the handle owns the dismiss gesture, leaving the body free to scroll. */
export const DrawerHandle = observer(({ modal }: { modal: ModalInstance }) => {
    const gesture = useRef<{ pointer: number; start: number; distance: number } | null>(null);
    const moved = useRef(false);
    if (!modal.isDrawer) return null;

    const reset = () => {
        gesture.current = null;
        modal.windowEl?.style.removeProperty('--drawer-drag');
        modal.windowEl?.removeAttribute('data-drawer-dragging');
    };
    const end = (event: PointerEvent<HTMLButtonElement>) => {
        const drag = gesture.current;
        if (!drag || drag.pointer !== event.pointerId) return;
        gesture.current = null;
        if (drag.distance >= CLOSE_DISTANCE) modal.dismissFromCloseButton();
        // A closed drawer leaves from where the finger let it go.
        if (!modal.isClosing || modal.hidden) reset();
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
                gesture.current = { pointer: event.pointerId, start: event.clientY, distance: 0 };
                event.currentTarget.setPointerCapture?.(event.pointerId);
            }}
            onPointerMove={event => {
                const drag = gesture.current;
                if (!drag || drag.pointer !== event.pointerId) return;
                moved.current ||= Math.abs(event.clientY - drag.start) > TAP_SLOP;
                drag.distance = Math.max(0, event.clientY - drag.start);
                modal.windowEl?.setAttribute('data-drawer-dragging', '');
                modal.windowEl?.style.setProperty('--drawer-drag', `${drag.distance}px`);
            }}
            onPointerUp={end}
            onPointerCancel={reset}
        />
    );
});
