import { Button } from '@clowdy/components/Button';
import { Dialog } from '@clowdy/components/Modal';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Close } from '@clowdy/icons/14';
import { useCompactScreen } from '@clowdy/lib/compactScreen';
import { useRef } from 'react';

import { titleWhenCut } from '../../shared/titleWhenCut';
import styles from './Automations.module.css';

import type { KeyboardEvent, ReactNode } from 'react';

/**
 * What belongs to the chosen part of the graph: a column beside it, over the graph where there is no room for both, and a drawer on a phone.
 * `isPinned` keeps the column with something in it while nothing is chosen. It is then only on a wide page.
 */
export function SideSheet({
    title,
    label = title,
    isOpen,
    isPinned = false,
    isRest = !isOpen,
    actions,
    onClose,
    children,
}: {
    title: string;
    label?: string;
    isOpen: boolean;
    isPinned?: boolean;
    /** It shows what stands there while nothing is chosen, so on a wide page there is nothing to close. */
    isRest?: boolean;
    actions?: ReactNode;
    onClose: () => void;
    children: ReactNode;
}) {
    const isPhone = useCompactScreen();
    const sheet = useRef<HTMLElement>(null);
    /** The keyboard goes back to the card the part belongs to, or the button that closed it takes the focus away with it. */
    const close = () => {
        sheet.current?.parentElement
            ?.querySelector<HTMLElement>('[data-node][data-selected]')
            ?.focus({ preventScroll: true });
        onClose();
    };
    const body = (
        <>
            <div className={styles.sheetHead}>
                <Text
                    as="h2"
                    variant="heading-5"
                    truncate
                    className={styles.headTitle}
                    onPointerEnter={titleWhenCut(title)}
                >
                    {title}
                </Text>
                {actions}
                <Button
                    size="sm"
                    variant="filling"
                    color="secondary"
                    iconOnly
                    className={isRest ? styles.narrowClose : undefined}
                    aria-label={m.common_close()}
                    onPress={close}
                >
                    <Close />
                </Button>
            </div>
            {children}
        </>
    );
    // The chosen step is gone as soon as the drawer closes, and the drawer still has to slide away with it.
    const last = useRef(body);
    if (isOpen) last.current = body;

    if (isPhone)
        return (
            <Dialog
                name="automation-step"
                isOpen={isOpen}
                onCancel={onClose}
                type="overlay"
                class={styles.drawer}
                ariaLabel={label}
                scrollable="hidden"
                shadow
                clickOut
                closeOnEscape
                closeButton={false}
            >
                <div className={styles.drawerBody}>{isOpen ? body : last.current}</div>
            </Dialog>
        );
    if (!isOpen && !isPinned) return null;
    const leave = (event: KeyboardEvent<HTMLElement>) => {
        if (event.key !== 'Escape' || event.defaultPrevented || isRest) return;
        event.preventDefault();
        close();
    };

    return (
        <aside
            ref={sheet}
            className={styles.sheet}
            tabIndex={-1}
            aria-label={label}
            data-side-sheet
            onKeyDown={leave}
            data-open={isOpen || undefined}
        >
            {body}
        </aside>
    );
}
