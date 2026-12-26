import * as m from '@clowdy/i18n/messages';
import { AttentionCircle } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useState } from 'react';

import { Alert, AlertDescription, AlertIcon } from '../Alert';
import { Box } from '../Box';
import { Button } from '../Button';
import { Input } from '../Input';
import { Modal, useModalContext, useModalTitleId } from '../Modal';
import { Show } from '../Show';
import { Text } from '../Text';
import { toast } from '../Toast';
import styles from './ConfirmModal.module.css';
import { Z_INDEX } from './layers';

import type { ReactNode } from 'react';
import type { ModalOptionsRaw } from '../Modal/typings';

export type OpenConfirmModalOptions = {
    title: string;
    /** A subtitle between the heading and the message. */
    description?: ReactNode;
    message: ReactNode;
    confirmLabel?: string;
    /** Emphasis for a non-destructive confirmation. */
    confirmColor?: 'primary' | 'contrast';
    cancelLabel?: string;
    cancelVariant?: 'bordered' | 'filled';
    /** Omit Cancel. The confirm button is the only action. */
    showCancel?: boolean;
    destructive?: boolean;
    /**
     * Which button takes the focus when the dialog opens: Confirm, as most dialogs want, or Cancel, for an action that cannot be taken back. With Cancel, Enter on the dialog's own
     * body (not on a button) does not confirm either: Enter does what the focused button does and nothing else.
     */
    initialFocus?: 'confirm' | 'cancel';
    /**
     * Where a failure of `onConfirm` is said: in a toast, which is the default, or in the dialog, under the message, where the person is looking. Either way the dialog stays open and
     * its buttons are back, and the next press tries again.
     */
    errorIn?: 'toast' | 'dialog';
    /** Keeps Confirm off (a choice in the message is still missing); Enter does not confirm either. */
    isConfirmDisabled?: boolean;
    /** Tooltip shown on the Confirm button while `isConfirmDisabled` blocks it. */
    confirmDisabledReason?: ReactNode;
    /** What the person has to type before Confirm works, for an action that must not happen by a stray press. The field takes the focus when the dialog opens. */
    confirmText?: string;
    onConfirm: () => void | Promise<void>;
    /**
     * A third way out, drawn at the start of the row, apart from Cancel and Confirm at its end: Discard beside Save. Pressing it runs `onPress` and closes the dialog.
     */
    secondaryAction?: { label: string; onPress: () => void };
    /** How far the buttons sit from the content: the gap of the dialog (the default), or as far as they sit from the dialog's edge, for content that ends in a block of its own (a card). */
    actionsSpacing?: 'gap' | 'edge';
};

const DEFAULT_MODAL_OPTIONS: ModalOptionsRaw = {
    shadow: true,
    width: 380,
    clickOut: true,
    closeOnEscape: true,
    closeButton: false,
    role: 'alertdialog',
    zIndex: Z_INDEX.confirm,
};

/** Stands for the text to type while the translated label is taken apart around it. */
const PLACEHOLDER = '\uFFFC';

let pendingDiscard: Promise<boolean> | null = null;

/** Discard dialog for a dirty form. Resolves true only when the person discards. */
export function confirmDiscardChanges(): Promise<boolean> {
    if (pendingDiscard) {
        return pendingDiscard;
    }

    const dialog = new Promise<boolean>(resolve => {
        let settled = false;

        const finish = (discard: boolean) => {
            if (settled) {
                return;
            }

            settled = true;
            resolve(discard);
        };

        openConfirmModal(
            {
                title: m.common_unsaved_changes(),
                message: m.common_discard_them_or_go_back_and_save(),
                confirmLabel: m.common_discard_changes(),
                cancelLabel: m.common_go_back(),
                destructive: true,
                onConfirm: () => {
                    finish(true);
                },
            },
            {
                onCancel: () => finish(false),
                onClose: () => finish(false),
            }
        );
    });

    pendingDiscard = dialog;
    void dialog.finally(() => {
        pendingDiscard = null;
    });

    return dialog;
}

export function openConfirmModal(options: OpenConfirmModalOptions, modalOptions?: ModalOptionsRaw) {
    return Modal.create({
        ...DEFAULT_MODAL_OPTIONS,
        ...modalOptions,
        component: <ConfirmModalContent {...options} />,
    });
}

export const ConfirmModalContent = observer(function ConfirmModalContent({
    title,
    description,
    message,
    confirmLabel = m.common_confirm(),
    confirmColor = 'primary',
    cancelLabel = m.common_cancel(),
    cancelVariant = 'bordered',
    showCancel = true,
    destructive,
    initialFocus = 'confirm',
    errorIn = 'toast',
    isConfirmDisabled: isBlocked = false,
    confirmDisabledReason,
    confirmText,
    onConfirm,
    secondaryAction,
    actionsSpacing = 'gap',
}: OpenConfirmModalOptions) {
    const { modal } = useModalContext();
    const [beforeText, afterText] = m.common_type_to_confirm({ text: PLACEHOLDER }).split(PLACEHOLDER);
    const titleId = useModalTitleId();
    const [isPending, setIsPending] = useState(false);
    const [failure, setFailure] = useState<string | undefined>();
    const [typed, setTyped] = useState('');
    const isConfirmDisabled = isBlocked || (confirmText !== undefined && typed.trim() !== confirmText.trim());

    const handleConfirm = async () => {
        if (isPending || isConfirmDisabled) {
            return;
        }

        setFailure(undefined);
        setIsPending(true);
        // Escape, an outside click or a close button would leave the action running with nothing on screen to say how it ends.
        modal.setDismissable(false);

        try {
            await onConfirm();
            modal.setDismissable(true);
            modal.cancel();
        } catch (error) {
            setIsPending(false);
            modal.setDismissable(true);

            const message = error instanceof Error ? error.message : m.common_something_went_wrong_please_try_again();

            if (errorIn === 'dialog') {
                setFailure(message);
            } else {
                toast.error({ message });
            }
        }
    };

    const buttons = (
        <>
            <Show when={showCancel}>
                <Button
                    variant={cancelVariant}
                    autoFocus={confirmText === undefined && initialFocus === 'cancel'}
                    isDisabled={isPending}
                    onPress={() => modal.cancel()}
                >
                    {cancelLabel}
                </Button>
            </Show>

            <Button
                autoFocus={confirmText === undefined && (initialFocus === 'confirm' || !showCancel)}
                color={destructive ? 'danger' : confirmColor}
                isPending={isPending}
                isDisabled={isPending || isConfirmDisabled}
                disabledReason={isConfirmDisabled && !isPending ? confirmDisabledReason : undefined}
                onPress={() => void handleConfirm()}
            >
                {confirmLabel}
            </Button>
        </>
    );

    return (
        <Box
            gap={actionsSpacing === 'edge' ? 'xxl' : 'xl'}
            padding="xxl"
            onKeyDown={event => {
                if (
                    event.key !== 'Enter' ||
                    event.defaultPrevented ||
                    isPending ||
                    isConfirmDisabled ||
                    initialFocus === 'cancel'
                ) {
                    return;
                }

                // Overlay / non-button focus: Enter confirms. Focused Cancel still cancels via its own activation.
                if (event.target instanceof HTMLButtonElement || event.target instanceof HTMLAnchorElement) {
                    return;
                }

                event.preventDefault();
                void handleConfirm();
            }}
        >
            <Box gap="md">
                <Text as="h2" variant="heading-3" id={titleId} wrap="anywhere" className="m-0">
                    {title}
                </Text>
                {description && (
                    <Text variant="md" color="secondary">
                        {description}
                    </Text>
                )}
                {typeof message === 'string' ? (
                    <Text variant="md" color="secondary">
                        {message}
                    </Text>
                ) : (
                    message
                )}
                {confirmText !== undefined && (
                    <Box as="label" gap="xs">
                        <Text variant="md">
                            {beforeText}
                            <code className={styles.confirmText}>{confirmText}</code>
                            {afterText}
                        </Text>
                        <Input
                            type="text"
                            autoFocus
                            variant="bordered"
                            value={typed}
                            isDisabled={isPending}
                            autoComplete="off"
                            spellCheck={false}
                            onChange={setTyped}
                        />
                    </Box>
                )}
                <Show when={failure}>
                    {text => (
                        <Alert color="danger">
                            <AlertIcon>
                                <AttentionCircle />
                            </AlertIcon>
                            <AlertDescription className="select-text">{text}</AlertDescription>
                        </Alert>
                    )}
                </Show>
            </Box>

            <Box
                direction="row"
                gap="md"
                fullWidth
                justify={secondaryAction ? 'between' : showCancel ? undefined : 'end'}
                equalWidth={(showCancel && !secondaryAction) || undefined}
            >
                {secondaryAction && (
                    <Button
                        variant="bordered"
                        isDisabled={isPending}
                        onPress={() => {
                            secondaryAction.onPress();
                            modal.cancel();
                        }}
                    >
                        {secondaryAction.label}
                    </Button>
                )}
                {secondaryAction ? (
                    <Box direction="row" gap="md">
                        {buttons}
                    </Box>
                ) : (
                    buttons
                )}
            </Box>
        </Box>
    );
});
