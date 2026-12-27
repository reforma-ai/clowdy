import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { useRef } from 'react';

import styles from '../styles/Modal.module.css';

import type { PointerEvent } from 'react';
import type { ModalInstance } from '../typings';

/** Only the handle owns the dismiss gesture, leaving the body free to scroll. */
export const DrawerHandle = observer(({ modal }: { modal: ModalInstance }) => {
    const gesture = useRef<{ pointer: number; start: number; distance: number } | null>(null);
    if (!modal.isDrawer) return null;

    const reset = () => {
        gesture.current = null;
        modal.windowEl?.style.removeProperty('--drawer-drag');
        modal.windowEl?.removeAttribute('data-drawer-dragging');
    };
    const end = (event: PointerEvent<HTMLButtonElement>) => {
        const drag = gesture.current;
        if (!drag || drag.pointer !== event.pointerId) return;
        reset();
        if (drag.distance >= 64) modal.dismissFromCloseButton();
    };

    return (
        <button
            type="button"
            className={styles.grab}
            data-modal-drawer-handle
            aria-label={m.common_close()}
            disabled={!modal.dismissable || modal.disabled}
            onClick={event => {
                if (event.detail === 0) modal.dismissFromCloseButton();
            }}
            onPointerDown={event => {
                if (event.button !== 0 || !modal.dismissable || modal.disabled) return;
                gesture.current = { pointer: event.pointerId, start: event.clientY, distance: 0 };
                event.currentTarget.setPointerCapture?.(event.pointerId);
            }}
            onPointerMove={event => {
                const drag = gesture.current;
                if (!drag || drag.pointer !== event.pointerId) return;
                drag.distance = Math.max(0, event.clientY - drag.start);
                modal.windowEl?.setAttribute('data-drawer-dragging', '');
                modal.windowEl?.style.setProperty('--drawer-drag', `${drag.distance}px`);
            }}
            onPointerUp={end}
            onPointerCancel={reset}
            onLostPointerCapture={reset}
        />
    );
});
