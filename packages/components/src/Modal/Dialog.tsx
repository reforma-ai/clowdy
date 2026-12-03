import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';

import Modal from './Modal';
import { ModalRoot } from './views/ModalRoot';

import type { ModalComponent, ModalInstance, ModalOptions, ModalOptionsRaw } from './typings';

export type DialogProps = {
    isOpen?: boolean;
    defaultOpen?: boolean;
    onOpenChange?: (open: boolean) => void;
    children?: ModalComponent;
} & ModalOptionsRaw;

export function Dialog({
    isOpen: _isOpen,
    defaultOpen = true,
    onOpenChange,
    children,
    component,
    ..._modalOptions
}: DialogProps) {
    const controlled = _isOpen !== undefined;
    const [internalOpen, setInternalOpen] = useState(defaultOpen);
    const isOpen = controlled ? _isOpen : internalOpen;

    const setOpen = useCallback(
        (open: boolean) => {
            if (!controlled) {
                setInternalOpen(open);
            }

            onOpenChange?.(open);
        },
        [controlled, onOpenChange]
    );

    const [instance, setInstance] = useState<ModalInstance | null>(null);
    const instanceRef = useRef(instance);
    const isOpenRef = useRef(isOpen);
    /** The close in progress was asked for by the parent (`isOpen` went false), not by the person (Escape, a click outside, the close button). */
    const closedByParent = useRef(false);

    useLayoutEffect(() => {
        instanceRef.current = instance;
    }, [instance]);

    useLayoutEffect(() => {
        isOpenRef.current = isOpen;
    }, [isOpen]);

    const resolvedComponent = children ?? component;

    const modalOptions = useMemo<Partial<ModalOptions>>(
        () => ({
            ..._modalOptions,
            component: resolvedComponent,
            reactHost: true,
            onOpen: modalInstance => {
                // A controlled dialog exists because its parent said it is open. Saying so again once the opening animation ends is late: the parent may have closed it since,
                // and the stale `true` would take that back.
                if (!controlled) {
                    setOpen(true);
                }

                _modalOptions.onOpen?.(modalInstance);
            },
            onClose: modalInstance => {
                // The parent closed it and asked for it again while it was still going away: a new modal replaces this one, and the parent is not told it is closed.
                const reopening = closedByParent.current && isOpenRef.current;

                closedByParent.current = false;

                if (!reopening) {
                    setOpen(false);
                }

                setInstance(null);
                _modalOptions.onClose?.(modalInstance);
            },
        }),
        [_modalOptions, resolvedComponent, setOpen, controlled]
    );

    useLayoutEffect(() => {
        if (!isOpen || instance) {
            return;
        }

        setInstance(Modal.create(modalOptions));
    }, [isOpen, instance, modalOptions]);

    useLayoutEffect(() => {
        if (instance) {
            instance.updateOptions(modalOptions);
        }
    }, [instance, isOpen, modalOptions]);

    useLayoutEffect(() => {
        if (instance && !isOpen) {
            closedByParent.current = true;
            void instance.close();
        }
    }, [isOpen, instance]);

    useLayoutEffect(
        () => () => {
            void instanceRef.current?.close(false, { restoreFocus: false });
        },
        []
    );

    if (!instance) {
        return;
    }

    return <ModalRoot modal={instance} />;
}
