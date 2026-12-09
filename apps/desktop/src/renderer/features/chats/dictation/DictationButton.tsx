import { Button } from '@clowdy/components/Button';
import { Popover } from '@clowdy/components/Popover';
import { Microphone } from '@clowdy/icons/16';
import { useEffect, useRef, useState } from 'react';
import { Dialog } from 'react-aria-components';

import { useRootStore } from '../../../stores';
import styles from './Dictation.module.css';
import { DictationSetup } from './DictationSetup';
import { dictation } from './dictationStore';
import { MicrophonePopover } from './MicrophoneChooser';

import type { DictationTarget } from './useDictationTarget';

/**
 * The microphone among the message box's controls. With the model installed a press records at once; without it the press opens the popover that
 * downloads it. A right click (or the context menu key) opens microphone preferences at any time. Absent in a
 * shell without dictation and on a computer that cannot run it; hidden in the box that is dictating, whose strip has Stop and Cancel.
 */
export function DictationButton({ target, isDisabled = false }: { target: DictationTarget; isDisabled?: boolean }) {
    const { ui } = useRootStore();
    const button = useRef<HTMLButtonElement>(null);
    const [open, setOpen] = useState(false);
    const [microphoneOpen, setMicrophoneOpen] = useState(false);

    useEffect(() => {
        setOpen(false);
        setMicrophoneOpen(false);
    }, [target.instance, target.key]);

    if (!dictation.offered) return null;

    const { kind } = dictation.phaseFor(target.instance, target.key);

    if (kind === 'permission' || kind === 'recording' || kind === 'transcribing') return null;

    const elsewhere = dictation.busy;
    const opensSetup = !dictation.ready;

    return (
        <span
            className={styles.trigger}
            onContextMenu={event => {
                event.preventDefault();
                setOpen(false);
                setMicrophoneOpen(true);
            }}
        >
            <Button
                ref={button}
                variant="filling"
                color="secondary"
                size="sm"
                iconOnly
                aria-label="Dictate"
                aria-haspopup="dialog"
                aria-expanded={open || microphoneOpen}
                tooltip="Dictate (right-click or Shift+F10 for microphone preferences)"
                onKeyDown={event => {
                    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                        event.preventDefault();
                        setOpen(false);
                        setMicrophoneOpen(true);
                    }
                }}
                isDisabled={elsewhere || isDisabled}
                disabledReason={elsewhere ? 'Dictation is running in another message box' : undefined}
                onPress={() => {
                    if (opensSetup) setOpen(true);
                    else target.begin();
                }}
            >
                <Microphone />
            </Button>
            <MicrophonePopover anchor={button} open={microphoneOpen} onOpenChange={setMicrophoneOpen} />
            {open && (
                <Popover triggerRef={button} isOpen onOpenChange={setOpen} placement="top" spacing="md" width={320}>
                    <Dialog aria-label="Dictation" className={styles.dialog}>
                        <DictationSetup
                            onDictate={() => {
                                setOpen(false);
                                target.begin();
                            }}
                            onOpenSettings={() => {
                                setOpen(false);
                                ui.openSettings('dictation');
                            }}
                        />
                    </Dialog>
                </Popover>
            )}
        </span>
    );
}
