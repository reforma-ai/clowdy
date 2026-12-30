import { Dialog } from '@clowdy/components/Modal';
import { useRef } from 'react';

import styles from './Screen.module.css';

import type { ReactNode } from 'react';

/** The open task on a phone: a drawer over the whole window, as every other window is there. It has the head of the panel, with its path and its Close. */
export function TaskDrawer({
    label,
    open,
    onClose,
    children,
}: {
    label: string;
    open: boolean;
    onClose: () => void;
    children: ReactNode;
}) {
    // The task is gone from the panel as soon as it is closed, and the drawer still has to slide away with it.
    const shown = useRef(children);
    if (open) shown.current = children;

    return (
        <Dialog
            name="task"
            isOpen={open}
            // The person closed it. It also goes away with the tools or for a wide window, and the task stays open then.
            onCancel={onClose}
            type="overlay"
            class={styles.drawer}
            ariaLabel={label}
            scrollable="hidden"
            shadow
            clickOut
            closeOnEscape
            closeButton={false}
            // The open task is a place of the history, and going back from it closes the drawer.
            backStep={false}
        >
            <>{shown.current}</>
        </Dialog>
    );
}
