import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { ListBox, ListBoxItem } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import { Separator } from '@clowdy/components/Separator';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown } from '@clowdy/icons/10';
import { reaction } from 'mobx';
import { type RefObject, useEffect, useRef, useState } from 'react';
import { Dialog } from 'react-aria-components';

import styles from './Dictation.module.css';
import { dictation } from './dictationStore';
import { microphoneChoice } from './microphoneChoice';
import { type MicrophonePreview, openMicrophonePreview } from './microphonePreview';
import { type MicrophoneSource, useMicrophones } from './microphones';
import { VoiceWaveform } from './VoiceWaveform';

const silent = () => 0;

export function MicrophoneChooser({ microphones }: { microphones?: MicrophoneSource }) {
    const [visible, setVisible] = useState(() => !document.hidden);
    const [revision, setRevision] = useState(0);
    const [preview, setPreview] = useState<MicrophonePreview>();
    const [error, setError] = useState<string>();
    const list = useMicrophones(microphones, revision);
    const chosen = microphoneChoice.chosen;
    const busy = dictation.busy;

    useEffect(() => {
        const onVisibility = () => setVisible(!document.hidden);
        document.addEventListener('visibilitychange', onVisibility);

        return () => document.removeEventListener('visibilitychange', onVisibility);
    }, []);

    useEffect(() => {
        if (!visible || busy || document.hidden) return;
        let disposed = false;
        let current: MicrophonePreview | undefined;
        setError(undefined);
        const stop = () => {
            disposed = true;
            current?.close();
            setPreview(undefined);
        };
        const unwatch = reaction(
            () => dictation.busy,
            value => {
                if (value) stop();
            }
        );
        const hide = () => {
            if (document.hidden) stop();
        };
        document.addEventListener('visibilitychange', hide);
        void (async () => {
            try {
                const access = await dictation.bridge?.requestMicrophone();
                if (disposed || dictation.busy) return;
                if (access === 'denied' || access === 'restricted') throw new Error('permission');
                const opened = await openMicrophonePreview(chosen?.id);
                if (disposed || dictation.busy) {
                    opened.close();
                    return;
                }
                current = opened;
                setPreview(opened);
                setRevision(value => value + 1);
            } catch {
                if (!disposed) {
                    setError("Couldn't access the microphone");
                }
            }
        })();
        return () => {
            disposed = true;
            current?.close();
            setPreview(undefined);
            unwatch();
            document.removeEventListener('visibilitychange', hide);
        };
    }, [visible, chosen?.id, busy]);

    const devices = list.kind === 'listed' ? list.devices : [];
    const unlisted = chosen && !devices.some(device => device.id === chosen.id);
    const missing = !!unlisted && list.kind === 'listed';
    return (
        <Box>
            <div className={styles.microphoneHead}>
                <Text variant="heading-6">{m.desktop_conversation_microphone()}</Text>
            </div>
            <ListBox
                className={styles.microphoneList}
                aria-label={m.desktop_conversation_microphone()}
                selectionMode="single"
                selectedKeys={[chosen?.id ?? 'default']}
                onSelectionChange={keys => {
                    if (keys === 'all') return;
                    const id = [...keys][0];
                    if (id === 'default') microphoneChoice.choose(null);
                    else {
                        const device = devices.find(item => item.id === id);
                        if (device) microphoneChoice.choose(device);
                    }
                }}
            >
                <ListBoxItem id="default" text="System default" />
                {devices.map(device => (
                    <ListBoxItem key={device.id} id={device.id} text={device.label} />
                ))}
                {unlisted && (
                    <ListBoxItem
                        id={chosen.id}
                        text={missing ? `${chosen.label} (not connected)` : chosen.label}
                        isDisabled={missing}
                    />
                )}
            </ListBox>
            <Separator spacing={0} />
            <Box paddingX="md" paddingY="sm" gap="xs">
                <VoiceWaveform level={preview?.level ?? silent} active={!!preview} />
                {busy && (
                    <Text variant="xs" color="secondary">
                        Dictation in progress
                    </Text>
                )}
                {error && (
                    <Text role="alert" variant="sm" color="danger">
                        {error}
                    </Text>
                )}
                {missing && (
                    <Text variant="xs" color="secondary">
                        This microphone isn't connected, so dictation uses the system default
                    </Text>
                )}
            </Box>
        </Box>
    );
}

export function MicrophonePopover({
    anchor,
    open,
    onOpenChange,
    microphones,
}: {
    anchor: RefObject<HTMLButtonElement | null>;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    microphones?: MicrophoneSource;
}) {
    return (
        open && (
            <Popover triggerRef={anchor} isOpen onOpenChange={onOpenChange} placement="top" spacing="none" width={320}>
                <Dialog aria-label={m.desktop_conversation_microphone_preferences()} style={{ outline: 'none' }}>
                    <MicrophoneChooser microphones={microphones} />
                </Dialog>
            </Popover>
        )
    );
}

export function MicrophoneSettings({ microphones }: { microphones?: MicrophoneSource }) {
    const anchor = useRef<HTMLButtonElement>(null);
    const [open, setOpen] = useState(false);
    return (
        <>
            <Button
                ref={anchor}
                size="sm"
                variant="filled"
                color="secondary"
                contentClassName={styles.microphoneTrigger}
                aria-label={m.desktop_conversation_input_device()}
                aria-haspopup="dialog"
                aria-expanded={open}
                onPress={() => setOpen(true)}
            >
                <span className={styles.microphoneValue}>
                    {microphoneChoice.chosen?.label ?? m.desktop_conversation_system_default()}
                </span>
                <ChevronDown aria-hidden="true" className={styles.microphoneChevron} />
            </Button>
            <MicrophonePopover anchor={anchor} open={open} onOpenChange={setOpen} microphones={microphones} />
        </>
    );
}
